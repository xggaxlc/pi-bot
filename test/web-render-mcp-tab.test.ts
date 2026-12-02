import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';
import { assertSettingsTabWiring } from './helpers/settings-tabs.js';

installSsrDialogPortal();

const { McpTab, McpTabView } = await importWeb<{ McpTab: any; McpTabView: any }>('features/settings/McpTab');
const { EditMcpModal, hasPlaintextSecretWarning } = await importWeb<{
  EditMcpModal: any;
  hasPlaintextSecretWarning: (input: {
    type: 'stdio' | 'sse';
    envStr: string;
    headersStr: string;
    oauthEnabled: boolean;
    oauthClientSecret: string;
  }) => boolean;
}>('features/settings/EditMcpModal');
const { McpOAuthModal, McpOAuthAuthorizationAction, safeMcpAuthorizationUrl } = await importWeb<{
  McpOAuthModal: any;
  McpOAuthAuthorizationAction: any;
  safeMcpAuthorizationUrl: (raw?: string) => string | null;
}>('features/settings/McpOAuthModal');

const noop = () => {};

const STDIO_SERVER = {
  name: 'context7',
  type: 'stdio' as const,
  command: 'npx',
  args: ['-y', '@upstash/context7-mcp'],
  connected: true,
  tools: [
    { name: 'resolve-library-id', description: 'Resolve library ID' },
    { name: 'query-docs', description: 'Query docs' },
  ],
};

const SSE_SERVER = {
  name: 'exa',
  type: 'sse' as const,
  url: 'https://mcp.exa.ai/mcp',
  connected: false,
  error: 'ECONNREFUSED 127.0.0.1:9999',
  tools: [],
};

test('MCP 服务页签接线：懒加载 + 路由 + 骨架', () => {
  assertSettingsTabWiring({
    tabId: 'mcp',
    tag: 'McpTab',
    module: 'features/settings/McpTab',
    why: 'MCP 服务列表与配置弹窗跟着设置页签按需加载',
  });
});

test('McpTab 本体静态渲染不报错（初始加载态）', async () => {
  const html = await renderUi(h(McpTab));
  assert.ok(html.includes('模型上下文协议 (MCP) 服务'));
  assert.ok(html.includes('添加 MCP 服务'));
  assert.ok(html.includes('加载 MCP 服务中'));
});

test('McpTabView 紧凑列表渲染 stdio / sse、状态、工具折叠与展开、测试结果与错误提示', async () => {
  const baseProps = {
    servers: [STDIO_SERVER, SSE_SERVER],
    loading: false,
    refreshing: false,
    error: null,
    testingName: null,
    testResultMsg: {
      context7: { ok: true, msg: '连接正常，已同步 2 个工具' },
    },
    expandedTools: { context7: false },
    onRefresh: noop,
    onAdd: noop,
    onEdit: noop,
    onDelete: noop,
    onTest: noop,
    onToggleTools: noop,
  };

  const collapsedHtml = await renderUi(h(McpTabView, baseProps));
  assert.ok(collapsedHtml.includes('context7'));
  assert.ok(collapsedHtml.includes('stdio'));
  assert.ok(collapsedHtml.includes('已连接'));
  assert.ok(collapsedHtml.includes('2 个工具'));
  assert.ok(collapsedHtml.includes('npx -y @upstash/context7-mcp'));
  assert.ok(collapsedHtml.includes('exa'));
  assert.ok(collapsedHtml.includes('sse'));
  assert.ok(collapsedHtml.includes('未连接'));
  assert.ok(collapsedHtml.includes('https://mcp.exa.ai/mcp'));
  assert.ok(collapsedHtml.includes('ECONNREFUSED 127.0.0.1:9999'));
  assert.ok(collapsedHtml.includes('连接正常，已同步 2 个工具'));
  assert.ok(collapsedHtml.includes('aria-expanded="false"'));
  assert.ok(!collapsedHtml.includes('resolve-library-id'), '未展开时不渲染工具明细');

  const expandedHtml = await renderUi(
    h(McpTabView, {
      ...baseProps,
      expandedTools: { context7: true },
    }),
  );
  assert.ok(expandedHtml.includes('aria-expanded="true"'));
  assert.ok(expandedHtml.includes('resolve-library-id'));
  assert.ok(expandedHtml.includes('query-docs'));
});

test('McpTabView 空态渲染', async () => {
  const html = await renderUi(
    h(McpTabView, {
      servers: [],
      loading: false,
      refreshing: false,
      error: null,
      testingName: null,
      testResultMsg: {},
      expandedTools: {},
      onRefresh: noop,
      onAdd: noop,
      onEdit: noop,
      onDelete: noop,
      onTest: noop,
      onToggleTools: noop,
    }),
  );
  assert.ok(html.includes('暂未配置 MCP 服务'));
  assert.ok(html.includes('立即添加'));
  assert.ok(html.includes('MCP 凭据变量（隔离存储）'));
});

test('McpTabView 渲染 OAuth 状态徽标、登录/注销按钮与隔离凭据变量列表（不含明文）', async () => {
  const oauthServer = {
    name: 'colab',
    type: 'sse' as const,
    url: 'https://colab.example.com/mcp',
    oauth: { clientId: 'cid', clientSecret: '${COLAB_SECRET}' },
    oauthStatus: { enabled: true, authorized: true, hasRefreshToken: true },
    connected: true,
    tools: [],
  };
  const needsAuthServer = {
    name: 'notion',
    type: 'sse' as const,
    url: 'https://mcp.notion.com/mcp',
    oauthStatus: { enabled: true, authorized: false, needsSignIn: true },
    connected: false,
    tools: [],
  };

  const html = await renderUi(
    h(McpTabView, {
      servers: [oauthServer, needsAuthServer],
      loading: false,
      refreshing: false,
      error: null,
      testingName: null,
      testResultMsg: {},
      expandedTools: {},
      onRefresh: noop,
      onAdd: noop,
      onEdit: noop,
      onDelete: noop,
      onTest: noop,
      onToggleTools: noop,
      onOAuthLogin: noop,
      onOAuthLogout: noop,
      secrets: [{ name: 'COLAB_SECRET', label: 'Colab', createdAt: 1, updatedAt: 1 }],
    }),
  );

  assert.ok(html.includes('OAuth 已授权'));
  assert.ok(html.includes('需要 OAuth 授权'));
  assert.ok(html.includes('重新授权'));
  assert.ok(html.includes('注销'));
  assert.ok(html.includes('OAuth 登录'));
  assert.ok(html.includes('${COLAB_SECRET}'));
});

test('hasPlaintextSecretWarning 检测明文密钥并放行 ${VAR} 变量占位', () => {
  assert.equal(
    hasPlaintextSecretWarning({
      type: 'sse',
      envStr: '',
      headersStr: 'x-api-key: sk-live-123456',
      oauthEnabled: false,
      oauthClientSecret: '',
    }),
    true,
  );
  assert.equal(
    hasPlaintextSecretWarning({
      type: 'sse',
      envStr: '',
      headersStr: 'x-api-key: ${EXA_API_KEY}',
      oauthEnabled: true,
      oauthClientSecret: '${GOOGLE_CLIENT_SECRET}',
    }),
    false,
  );
  assert.equal(
    hasPlaintextSecretWarning({
      type: 'sse',
      envStr: '',
      headersStr: '',
      oauthEnabled: true,
      oauthClientSecret: 'raw-client-secret',
    }),
    true,
  );
  assert.equal(
    hasPlaintextSecretWarning({
      type: 'stdio',
      envStr: 'GITHUB_TOKEN=ghp_plain',
      headersStr: '',
      oauthEnabled: false,
      oauthClientSecret: '',
    }),
    true,
  );
  assert.equal(
    hasPlaintextSecretWarning({
      type: 'stdio',
      envStr: 'GITHUB_TOKEN=${GITHUB_TOKEN}',
      headersStr: '',
      oauthEnabled: false,
      oauthClientSecret: '',
    }),
    false,
  );
});

test('EditMcpModal 与 McpOAuthModal 在 SSR Portal 下本体可渲染', async () => {
  const editHtml = await renderUi(
    h(EditMcpModal, {
      open: true,
      onOpenChange: noop,
      server: {
        name: 'colab',
        type: 'sse',
        url: 'https://colab.example.com/mcp',
        oauth: { clientId: 'cid', clientSecret: '${COLAB_SECRET}' },
        connected: false,
        tools: [],
      },
      onSaved: noop,
    }),
  );
  assert.ok(editHtml.includes('编辑 MCP 服务 · colab'));
  assert.ok(editHtml.includes('OAuth 2.0 认证'));
  assert.ok(editHtml.includes('工作目录') || editHtml.includes('通信协议'));

  const oauthHtml = await renderUi(
    h(McpOAuthModal, {
      open: true,
      onOpenChange: noop,
      server: SSE_SERVER,
      onAuthorized: noop,
    }),
  );
  assert.ok(oauthHtml.includes('MCP OAuth 授权 · exa'));
  assert.ok(oauthHtml.includes('正在准备 OAuth 授权链接'));

  // 已保存掩码密钥（哨兵常量）时：输入框不回填掩码字符，改用 placeholder 提示「已保存（留空则保持不变）」
  const maskedEditHtml = await renderUi(
    h(EditMcpModal, {
      open: true,
      onOpenChange: noop,
      server: {
        name: 'colab_masked',
        type: 'sse',
        url: 'https://colab.example.com/mcp',
        oauth: { clientId: 'cid', clientSecret: mcpFormHelpers.MCP_MASKED_SECRET },
        connected: false,
        tools: [],
      },
      onSaved: noop,
    }),
  );
  assert.ok(maskedEditHtml.includes('已保存（留空则保持不变）'));
  assert.equal(
    maskedEditHtml.includes(`value="${mcpFormHelpers.MCP_MASKED_SECRET}"`),
    false,
    '掩码占位符不回填为明文 input value',
  );

  // 非法变量名 ${1}（首字符为数字）仍按机密打码；合法 ${VAR_1} 才当变量引用明文显示
  const digitVarHtml = await renderUi(
    h(EditMcpModal, {
      open: true,
      onOpenChange: noop,
      server: {
        name: 'colab_digit_var',
        type: 'sse',
        url: 'https://colab.example.com/mcp',
        oauth: { clientId: 'cid', clientSecret: '${1}' },
        connected: false,
        tools: [],
      },
      onSaved: noop,
    }),
  );
  const digitVarTag =
    digitVarHtml.match(/<input[^>]*name="mcp-oauth-client-secret"[^>]*>/)?.[0] ?? '';
  assert.ok(digitVarHtml.includes('value="${1}"'));
  assert.match(digitVarTag, /-webkit-text-security:\s*disc/i, '非法变量名仍要打码');

  const legalVarHtml = await renderUi(
    h(EditMcpModal, {
      open: true,
      onOpenChange: noop,
      server: {
        name: 'colab_legal_var',
        type: 'sse',
        url: 'https://colab.example.com/mcp',
        oauth: { clientId: 'cid', clientSecret: '${VAR_1}' },
        connected: false,
        tools: [],
      },
      onSaved: noop,
    }),
  );
  const legalVarTag =
    legalVarHtml.match(/<input[^>]*name="mcp-oauth-client-secret"[^>]*>/)?.[0] ?? '';
  assert.match(legalVarTag, /value="\$\{VAR_1\}"/);
  assert.doesNotMatch(legalVarTag, /-webkit-text-security/i, '合法变量引用应明文显示');
});


// ---------------------------------------------------------------------------
// P2 / P3 / P4 / P9（MCP 密钥掩码收尾）
// ---------------------------------------------------------------------------

const mcpFormHelpers = await importWeb<{
  MCP_MASKED_SECRET: string;
  buildMcpPayloadFromForm: (fields: Record<string, unknown>) => {
    oauth?: { clientId?: string; clientSecret?: string };
  };
}>('features/settings/mcp/mcpFormHelpers');

const domainSecrets = await import('../src/domain/mcp-secrets.js');

const baseSseFields = {
  type: 'sse' as const,
  command: '',
  argsStr: '',
  envStr: '',
  cwd: '',
  url: 'https://mcp.example.com/mcp',
  headersStr: '',
  oauthEnabled: true,
  oauthClientId: 'cid',
  oauthScope: '',
  oauthCallbackUrl: '',
  oauthCallbackPort: '',
  oauthClientRegistration: 'auto' as const,
  oauthAuthServerMetadataUrl: '',
};

test('P9 前端：掩码哨兵与后端常量逐字一致，且不与字面值冲突', () => {
  assert.equal(mcpFormHelpers.MCP_MASKED_SECRET, domainSecrets.MCP_MASKED_SECRET);
  assert.equal(mcpFormHelpers.MCP_MASKED_SECRET, '__MCP_MASKED_SECRET__');
});

test('P4 前端：未改动提交哨兵、主动清空提交空串、输入新值提交新值', () => {
  const untouched = mcpFormHelpers.buildMcpPayloadFromForm({
    ...baseSseFields,
    oauthClientSecret: '',
    hasSavedClientSecret: true,
  });
  assert.equal(untouched.oauth?.clientSecret, mcpFormHelpers.MCP_MASKED_SECRET);

  const cleared = mcpFormHelpers.buildMcpPayloadFromForm({
    ...baseSseFields,
    oauthClientSecret: '',
    hasSavedClientSecret: true,
    oauthClientSecretDirty: true,
  });
  assert.equal(cleared.oauth?.clientSecret, '');

  const replaced = mcpFormHelpers.buildMcpPayloadFromForm({
    ...baseSseFields,
    oauthClientSecret: 'brand-new-secret',
    hasSavedClientSecret: true,
    oauthClientSecretDirty: true,
  });
  assert.equal(replaced.oauth?.clientSecret, 'brand-new-secret');

  // 没有已保存 secret 且未改动 -> 不提交 clientSecret
  const fresh = mcpFormHelpers.buildMcpPayloadFromForm({
    ...baseSseFields,
    oauthClientSecret: '',
  });
  assert.equal(fresh.oauth !== undefined && 'clientSecret' in fresh.oauth, false);
});

test('P3 前端：占位符 + 明文混合值触发明文告警，纯引用不告警', () => {
  const warn = (headersStr: string) =>
    hasPlaintextSecretWarning({
      type: 'sse',
      envStr: '',
      headersStr,
      oauthEnabled: false,
      oauthClientSecret: '',
    });

  assert.equal(warn('Authorization: Bearer ${TOKEN}'), false);
  assert.equal(warn('Authorization: Bearer ${TOKEN}-plainfallback'), true);
  assert.equal(warn('Authorization: ${TOKEN}'), false);
  assert.equal(warn('Authorization: Basic ${USER}:${PASS}'), false);
  assert.equal(warn('Authorization: Basic ${USER}:plain-password'), true);
});

/** 从渲染结果里取指定 `name` 的输入元素的开始标签（属性顺序不可依赖，断言一律贴在该标签上）。 */
function inputTagByName(html: string, name: string): string {
  const tag = html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0];
  assert.ok(tag, `渲染结果里应存在 name="${name}" 的输入元素`);
  return tag!;
}

test('McpSecretsSection 禁用浏览器密码自动填充（逐字段不是密码框、带忽略属性、可键盘显隐）', async () => {
  const { McpSecretsSection } = await importWeb<{ McpSecretsSection: any }>(
    'features/settings/mcp/McpSecretsPanel',
  );
  const html = await renderUi(
    h(McpSecretsSection, {
      secrets: [],
      loading: false,
      onSaveSecret: async () => {},
      onDeleteSecret: async () => {},
    }),
  );
  assert.match(html, /<form[^>]+autocomplete="off"/i);

  // 凭据值：整页唯一真正带机密的那一个框，断言必须贴到它自己身上（曾经的全文正则会被同页其它 input 满足）。
  const valueTag = inputTagByName(html, 'mcp-secret-value');
  assert.match(valueTag, /type="text"/);
  assert.doesNotMatch(valueTag, /type="password"/);
  assert.match(valueTag, /-webkit-text-security:\s*disc/i);
  assert.match(valueTag, /autocomplete="off"/i);
  assert.match(valueTag, /data-1p-ignore="true"/);
  assert.match(valueTag, /data-lpignore="true"/);
  assert.match(valueTag, /data-bwignore="true"/);

  // 变量名 / 备注同样不得触发密码管理器（三个字段逐个断言，漏一个就红）
  for (const name of ['mcp-secret-name', 'mcp-secret-label']) {
    const tag = inputTagByName(html, name);
    assert.match(tag, /type="text"/);
    assert.match(tag, /data-1p-ignore="true"/);
    assert.match(tag, /data-lpignore="true"/);
    assert.match(tag, /data-bwignore="true"/);
  }

  // 显隐按钮要能被键盘聚焦（tabIndex=-1 会让键盘用户看不见自己输入的内容）
  const revealTag = html.match(/<button[^>]*aria-label="显示凭据值"[^>]*>/)?.[0] ?? '';
  assert.ok(revealTag, '凭据值输入框应有显隐按钮');
  assert.match(revealTag, /aria-pressed="false"/);
  assert.doesNotMatch(revealTag, /tabindex="-1"/i);
});

test('浏览器不支持 -webkit-text-security 时凭据框退回 type="password"（Firefox 不得明文）', async () => {
  const { resetTextSecurityDetection } = await importWeb<{ resetTextSecurityDetection: () => void }>(
    'lib/secretInput',
  );
  const { McpSecretsSection } = await importWeb<{ McpSecretsSection: any }>(
    'features/settings/mcp/McpSecretsPanel',
  );
  const scope = globalThis as { CSS?: unknown };
  const saved = scope.CSS;
  scope.CSS = { supports: () => false }; // Firefox：没有 CSS.supports 对 -webkit-text-security 的支持
  resetTextSecurityDetection();
  try {
    const html = await renderUi(
      h(McpSecretsSection, {
        secrets: [],
        loading: false,
        onSaveSecret: async () => {},
        onDeleteSecret: async () => {},
      }),
    );
    const valueTag = inputTagByName(html, 'mcp-secret-value');
    assert.match(valueTag, /type="password"/);
    assert.doesNotMatch(valueTag, /-webkit-text-security/i);
    // 覆盖不了打码就得靠密码管理器的忽略属性兜底
    assert.match(valueTag, /data-1p-ignore="true"/);
    assert.match(valueTag, /data-lpignore="true"/);
    assert.match(valueTag, /data-bwignore="true"/);
  } finally {
    scope.CSS = saved;
    resetTextSecurityDetection();
  }
});

test('MCP OAuth Client Secret 不是密码框（text + 打码 + 忽略属性 + 可显隐），VAR 引用保持明文', async () => {
  const { McpOAuthFields } = await importWeb<{ McpOAuthFields: any }>(
    'features/settings/mcp/McpOAuthFields',
  );
  const baseProps = {
    oauthEnabled: true,
    onOAuthEnabledChange: noop,
    oauthClientId: '',
    onOAuthClientIdChange: noop,
    oauthClientSecret: 'plain-client-secret',
    onOAuthClientSecretChange: noop,
    hasSavedClientSecret: false,
    clientSecretDirty: false,
    oauthScope: '',
    onOAuthScopeChange: noop,
    oauthCallbackUrl: '',
    onOAuthCallbackUrlChange: noop,
    oauthCallbackPort: '',
    onOAuthCallbackPortChange: noop,
    oauthClientRegistration: 'auto' as const,
    onOAuthClientRegistrationChange: noop,
    oauthAuthServerMetadataUrl: '',
    onOAuthAuthServerMetadataUrlChange: noop,
  };
  const html = await renderUi(h(McpOAuthFields, baseProps));
  const secretTag = inputTagByName(html, 'mcp-oauth-client-secret');
  assert.match(secretTag, /type="text"/);
  assert.doesNotMatch(secretTag, /type="password"/);
  assert.match(secretTag, /-webkit-text-security:\s*disc/i);
  assert.match(secretTag, /autocomplete="off"/i);
  assert.match(secretTag, /data-1p-ignore="true"/);
  assert.match(secretTag, /data-lpignore="true"/);
  assert.match(secretTag, /data-bwignore="true"/);
  const revealTag = html.match(/<button[^>]*aria-label="显示 Client Secret"[^>]*>/)?.[0] ?? '';
  assert.ok(revealTag, 'Client Secret 应有显隐按钮');
  assert.match(revealTag, /aria-pressed="false"/);
  assert.doesNotMatch(revealTag, /tabindex="-1"/i);

  // `${VAR}` 引用不是机密，保持明文可见（不打码）
  const varRefHtml = await renderUi(
    h(McpOAuthFields, { ...baseProps, oauthClientSecret: '${OAUTH_CLIENT_SECRET}' }),
  );
  const varRefTag = inputTagByName(varRefHtml, 'mcp-oauth-client-secret');
  assert.match(varRefTag, /type="text"/);
  assert.doesNotMatch(varRefTag, /-webkit-text-security/i);
});

test('McpTabView 渲染禁用状态徽标与启用/禁用开关（role="switch"）', async () => {
  const html = await renderUi(
    h(McpTabView, {
      servers: [
        { ...STDIO_SERVER, enabled: true },
        { ...SSE_SERVER, enabled: false },
      ],
      loading: false,
      refreshing: false,
      error: null,
      testingName: null,
      togglingName: null,
      testResultMsg: {},
      expandedTools: {},
      onRefresh: noop,
      onAdd: noop,
      onEdit: noop,
      onDelete: noop,
      onTest: noop,
      onToggleTools: noop,
      onToggleEnabled: noop,
    }),
  );
  assert.ok(html.includes('已连接'));
  assert.ok(html.includes('已禁用'));
  assert.ok(!html.includes('ECONNREFUSED 127.0.0.1:9999'), '已禁用服务不展示旧连接错误');
  assert.match(html, /role="switch"[^>]+aria-checked="true"/);
  assert.match(html, /role="switch"[^>]+aria-checked="false"/);
});

test('C3：任意一张卡片切换中时，所有开关都进 disabled 态（另一张不再静默失效）', async () => {
  const baseProps = {
    servers: [
      { ...STDIO_SERVER, enabled: true },
      { ...SSE_SERVER, enabled: true },
    ],
    loading: false,
    refreshing: false,
    error: null,
    testingName: null,
    testResultMsg: {},
    expandedTools: {},
    onRefresh: noop,
    onAdd: noop,
    onEdit: noop,
    onDelete: noop,
    onTest: noop,
    onToggleTools: noop,
    onToggleEnabled: noop,
  };

  // 只有被点的那张在排队：`handleToggleEnabled` 的 `if (togglingName) return;` 是全局闸门，
  // 所以另一张的开关也必须是 disabled —— 否则点下去没反应（静默失效）。
  const switchingHtml = await renderUi(h(McpTabView, { ...baseProps, togglingName: 'exa' }));
  const switches = switchingHtml.match(/<button[^>]*role="switch"[^>]*>/g) ?? [];
  assert.equal(switches.length, 2, '两张卡片各有一个开关');
  for (const tag of switches) {
    assert.ok(tag.includes('disabled'), `切换中所有开关都要 disabled：${tag.slice(0, 120)}`);
    assert.ok(tag.includes('cursor-wait'), '切换中要给出等待光标，不能看起来可点');
  }

  const idleHtml = await renderUi(h(McpTabView, { ...baseProps, togglingName: null }));
  const idleSwitches = idleHtml.match(/<button[^>]*role="switch"[^>]*>/g) ?? [];
  assert.equal(idleSwitches.length, 2);
  for (const tag of idleSwitches) {
    assert.equal(tag.includes('disabled'), false, '空闲时开关可点');
  }
});

test('C5：McpSecretsSection 不再生成没人引用的 id（useId 死代码已删）', async () => {
  const source = readWebSource('features/settings/mcp/McpSecretsPanel.tsx');
  assert.equal(source.includes('useId'), false, '没有 <label htmlFor> 就不要再申请 id');
  assert.equal(/nameInputId|valueInputId|labelInputId/.test(source), false, '三个 id 变量已删');

  const { McpSecretsSection } = await importWeb<{ McpSecretsSection: any }>('features/settings/mcp/McpSecretsPanel');
  const html = await renderUi(
    h(McpSecretsSection, {
      secrets: [],
      loading: false,
      onSaveSecret: async () => {},
      onDeleteSecret: async () => {},
    }),
  );
  assert.equal(/ id="/.test(html), false, '表单控件不再带孤立的 id 属性（无障碍靠 aria-label）');
  // 无障碍不能因此退化：三个输入仍然各有 aria-label / placeholder。
  for (const label of ['凭据变量名', '凭据值', '凭据备注']) {
    assert.ok(html.includes(`aria-label="${label}"`), `${label} 仍要有 aria-label`);
  }
});

test('McpOAuthAuthorizationAction 仅放行安全 http(s) 授权链接并拦截危险协议/内嵌凭据', async () => {
  assert.equal(safeMcpAuthorizationUrl('https://accounts.google.com/o/oauth2/auth'), 'https://accounts.google.com/o/oauth2/auth');
  assert.equal(safeMcpAuthorizationUrl('http://127.0.0.1:8080/authorize'), 'http://127.0.0.1:8080/authorize');
  assert.equal(safeMcpAuthorizationUrl('javascript:alert(1)'), null);
  assert.equal(safeMcpAuthorizationUrl('file:///etc/passwd'), null);
  assert.equal(safeMcpAuthorizationUrl('https://user:pass@evil.com/auth'), null);

  const okHtml = await renderUi(
    h(McpOAuthAuthorizationAction, { authorizationUrl: 'https://accounts.google.com/o/oauth2/auth' }),
  );
  assert.match(okHtml, /<a[^>]+href="https:\/\/accounts\.google\.com\/o\/oauth2\/auth"/);
  assert.match(okHtml, /打开授权页面/);

  for (const bad of ['javascript:alert(1)', 'file:///home/user/a', 'https://user:pass@evil.com/auth', '']) {
    const badHtml = await renderUi(h(McpOAuthAuthorizationAction, { authorizationUrl: bad }));
    assert.equal(badHtml.includes('<a '), false, `非法授权链接不得渲染 <a>：${bad}`);
    assert.match(badHtml, /role="alert"/);
    assert.match(badHtml, /未检测到有效的授权链接/);
  }
});
