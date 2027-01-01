import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';
import { assertSettingsTabWiring } from './helpers/settings-tabs.js';

installSsrDialogPortal();

const { ACP_PRESETS } = await importWeb<{
  ACP_PRESETS: Array<{ id: string; name: string; command: string; args: string[]; permissionMode: string; hint?: string }>;
}>('features/settings/acp/presets');
const { AcpTab, AcpTabView } = await importWeb<{ AcpTab: any; AcpTabView: any }>(
  'features/settings/AcpTab',
);
const { EditAcpModal } = await importWeb<{ EditAcpModal: any }>('features/settings/EditAcpModal');
const { AcpAuthModalView, safeAcpAuthUrl, sortAcpAuthMethods, startAcpAuthPolling } = await importWeb<{
  AcpAuthModalView: any;
  safeAcpAuthUrl: (raw?: string) => string | null;
  sortAcpAuthMethods: (methods: any[]) => any[];
  startAcpAuthPolling: (options: {
    poll: () => Promise<any>;
    onUpdate: (view: any) => void;
    onAuthorized: (view: any) => Promise<void> | void;
    onTerminal: (view: any) => void;
    onExpired: (err: unknown) => void;
    intervalMs?: number;
    doc?: {
      visibilityState: string;
      addEventListener: (type: 'visibilitychange', listener: () => void) => void;
      removeEventListener: (type: 'visibilitychange', listener: () => void) => void;
    };
  }) => () => void;
}>('features/settings/AcpAuthModal');
const { filterSlashMenuItems } = await importWeb<{
  filterSlashMenuItems: (params: any) => any[];
}>('features/chat/lib/slashCommands');
const { getToolInputSummary } = await importWeb<{
  getToolInputSummary: (toolName?: string, toolArgs?: Record<string, unknown>) => string;
}>('lib/toolDisplay');
const { CreateBotModal } = await importWeb<{ CreateBotModal: any }>('components/CreateBotModal');
const { AcpDirectControls } = await importWeb<{ AcpDirectControls: any }>('features/chat/ChatInputBar');
const { SidebarBotRow } = await importWeb<{ SidebarBotRow: any }>('features/sidebar/SidebarBotRow');
const { formatAcpPlatformLabel } = await importWeb<{
  formatAcpPlatformLabel: (acpAgentId?: string | null) => string;
}>('lib/acpLabel');
const { formatAcpSidebarLabel } = await importWeb<{
  formatAcpSidebarLabel: (acpAgentId?: string | null) => string;
}>('features/sidebar/sidebarHelpers');
const { RuntimeSection } = await importWeb<{ RuntimeSection: any }>('features/inspector/RuntimeSection');
const {
  AcpUsageQuota,
  formatQuotaPercent,
  formatQuotaResetCountdown,
  formatQuotaWindowLabel,
  quotaBarColorClass,
} = await importWeb<{
  AcpUsageQuota: any;
  formatQuotaPercent: (fraction: number) => string;
  formatQuotaWindowLabel: (bucket: { window?: string; name: string }) => string;
  formatQuotaResetCountdown: (resetTime: string | undefined, nowMs?: number) => string | null;
  quotaBarColorClass: (fraction: number) => string;
}>('components/AcpUsageQuota');

const noop = () => {};

const READY_AGENT = {
  id: 'antigravity',
  name: 'Google Antigravity',
  description: '端到端代码重构与分析',
  command: 'agy',
  args: ['acp'],
  envKeys: ['GEMINI_API_KEY'],
  permissionMode: 'auto_allow' as const,
  timeoutSec: 600,
  enabled: true,
  connected: true,
  authenticated: true as const,
  needsAuth: false,
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
  authMethods: [
    { id: 'oauth-personal', name: 'Log in with Google', type: 'agent' as const },
    { id: 'terminal-login', name: 'Log in from the terminal', type: 'terminal' as const, args: ['--login'] },
  ],
  supportsLogout: true,
  supportsLoadSession: true,
  models: [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  ],
  thinkingLevels: [
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
  ],
};

const NEEDS_AUTH_AGENT = {
  ...READY_AGENT,
  id: 'agy-unauthed',
  name: 'Antigravity Unauthed',
  authenticated: false as const,
  needsAuth: true,
  models: [],
  thinkingLevels: [],
};

test('ACP 预设列表包含 Antigravity、内置 Codex 与 CodeBuddy 预设并守住参数约束', () => {
  assert.deepEqual(
    ACP_PRESETS.map((p) => p.id),
    ['antigravity', 'codex', 'codebuddy'],
  );
  // Antigravity 用户协议：只能用**未修改的**官方 harness，因此预设必须是 `agy acp`（正式 ACP 入口），
  // 不能加绕过 runtime 的参数。
  const antigravity = ACP_PRESETS[0];
  assert.equal(antigravity.command, 'agy');
  assert.deepEqual(antigravity.args, ['acp']);
  assert.equal(antigravity.args.some((arg) => /token|oauth|proxy|api[-_]?key/i.test(arg)), false);

  const codex = ACP_PRESETS[1];
  assert.equal(codex.command, 'codex-acp');
  assert.deepEqual(codex.args, []);
  assert.equal(codex.args.some((arg) => /token|oauth|proxy|api[-_]?key/i.test(arg)), false);

  const codebuddy = ACP_PRESETS[2];
  assert.equal(codebuddy.command, 'codebuddy');
  assert.deepEqual(codebuddy.args, ['--acp']);
  assert.equal(codebuddy.args.some((arg) => /token|oauth|proxy|api[-_]?key/i.test(arg)), false);
});

test('ACP 智能体页签接线：懒加载 + 路由 + 骨架', () => {
  assertSettingsTabWiring({
    tabId: 'acp',
    tag: 'AcpTab',
    module: 'features/settings/AcpTab',
    why: '外部 ACP 智能体管理与授权弹窗跟着设置页签按需加载',
  });
});

test('AcpTab 本体静态渲染不报错（初始加载态）', async () => {
  const html = await renderUi(h(AcpTab));
  assert.ok(html.includes('外部智能体 (ACP)'));
  assert.ok(html.includes('添加智能体'));
  assert.ok(html.includes('读取外部 ACP 智能体配置'));
});

test('AcpTabView 渲染空态一键预设与已配置智能体状态', async () => {
  const emptyHtml = await renderUi(
    h(AcpTabView, {
      agents: [],
      loading: false,
      refreshing: false,
      error: null,
      testingId: null,
      testResultMsg: {},
      onRefresh: noop,
      onAdd: noop,
      onQuickAdd: noop,
      onEdit: noop,
      onDelete: noop,
      onTest: noop,
      onToggleEnabled: noop,
      onAuthLogin: noop,
      onAuthLogout: noop,
    }),
  );
  assert.ok(emptyHtml.includes('尚未接入外部 ACP 智能体'));
  assert.ok(emptyHtml.includes('Google Antigravity'));
  assert.ok(emptyHtml.includes('OpenAI Codex'));
  assert.ok(emptyHtml.includes('CodeBuddy Code'));
  // 信任模型要写在页面上，不能只在代码注释里：高信任委派 + 不委派机密 + 授权不共享
  assert.ok(emptyHtml.includes('当前用户身份'));
  assert.ok(emptyHtml.includes('需要你审批'));
  assert.ok(emptyHtml.includes('密钥'));
  assert.ok(emptyHtml.includes('不要多人共享'));
  assert.ok(emptyHtml.includes('agy acp'));
  assert.ok(emptyHtml.includes('codex-acp'));
  assert.ok(emptyHtml.includes('codebuddy --acp'));
  assert.ok(emptyHtml.includes('一键添加'));
  assert.ok(emptyHtml.includes('推荐'));
  assert.equal(emptyHtml.includes('Gemini CLI'), false);
  assert.equal(emptyHtml.includes('--experimental-acp'), false);

  const listHtml = await renderUi(
    h(AcpTabView, {
      agents: [READY_AGENT, NEEDS_AUTH_AGENT],
      loading: false,
      refreshing: false,
      error: null,
      testingId: null,
      testResultMsg: {
        antigravity: { ok: true, msg: '连接成功（2 个可用模型）' },
      },
      onRefresh: noop,
      onAdd: noop,
      onEdit: noop,
      onDelete: noop,
      onTest: noop,
      onToggleEnabled: noop,
      onAuthLogin: noop,
      onAuthLogout: noop,
    }),
  );
  assert.ok(listHtml.includes('已就绪'));
  assert.ok(listHtml.includes('待授权'));
  assert.ok(listHtml.includes('授权登录'));
  assert.ok(listHtml.includes('重新授权'));
  assert.ok(listHtml.includes('需要登录账号后才能委派任务'));
  assert.ok(listHtml.includes('退出'));
  assert.ok(listHtml.includes('gemini-4-neon'));
  assert.ok(listHtml.includes('role="switch"'));

  const readyWithStalePromptHtml = await renderUi(
    h(AcpTabView, {
      agents: [READY_AGENT, NEEDS_AUTH_AGENT],
      loading: false,
      refreshing: false,
      error: null,
      testingId: null,
      testResultMsg: {
        antigravity: { ok: false, msg: '已接入，请点击「授权登录」完成账号登录' },
      },
      onRefresh: noop,
      onAdd: noop,
      onEdit: noop,
      onDelete: noop,
      onTest: noop,
      onToggleEnabled: noop,
      onAuthLogin: noop,
      onAuthLogout: noop,
    }),
  );
  assert.ok(readyWithStalePromptHtml.includes('已就绪'));
  assert.equal(readyWithStalePromptHtml.includes('去对话'), false);
  assert.equal(readyWithStalePromptHtml.includes('创建直连对话'), false);
  assert.equal(readyWithStalePromptHtml.includes('请点击「授权登录」完成账号登录'), false);
});

test('EditAcpModal 简化创建与编辑渲染及 SecretInput 防密码管理器约定', async () => {
  const createHtml = await renderUi(
    h(EditAcpModal, {
      open: true,
      onOpenChange: noop,
      initialPreset: ACP_PRESETS[0],
      onSaved: noop,
    }),
  );
  assert.ok(createHtml.includes('默认参数已填好'));
  assert.ok(createHtml.includes('高级设置'));
  assert.ok(createHtml.includes('aria-expanded="false"'));
  assert.ok(createHtml.includes('保存并接入'));
  assert.equal(createHtml.includes('Gemini CLI'), false);
  // 预设默认 follow_policy：跟随 Bot 安全模式（推荐）
  assert.ok(createHtml.includes('跟随 Bot 安全模式'));
  assert.ok(createHtml.includes('统一控制'));

  const editHtml = await renderUi(
    h(EditAcpModal, {
      open: true,
      onOpenChange: noop,
      agent: READY_AGENT,
      onSaved: noop,
    }),
  );
  assert.ok(editHtml.includes('编辑 ACP 智能体'));
  assert.ok(editHtml.includes('GEMINI_API_KEY=••••'));
  assert.ok(editHtml.includes('当前用户身份'));
  assert.ok(editHtml.includes('只在完全信任这个 CLI 时使用'));
  assert.ok(editHtml.includes('高级设置'));
  assert.match(editHtml, /<select\b[^>]*\bid="acp-model"/);
  assert.ok(editHtml.includes('留空用账号默认'));
  assert.ok(editHtml.includes('Gemini 4 Neon'));
  assert.match(editHtml, /<select\b[^>]*\bid="acp-thinking"/);
  assert.ok(editHtml.includes('High'));

  const unprobedEditHtml = await renderUi(
    h(EditAcpModal, {
      open: true,
      onOpenChange: noop,
      agent: NEEDS_AUTH_AGENT,
      onSaved: noop,
    }),
  );
  assert.ok(unprobedEditHtml.includes('<input id="acp-model" type="text"'));
  assert.ok(unprobedEditHtml.includes('<input id="acp-thinking" type="text"'));

  // 环境变量子表单（唯一会在 ACP 弹窗里收凭据的地方）拆到了 acp/EnvRowsEditor.tsx，
  // 所以「凭据一律走 SecretInput、不许 type=password」这条守卫要跟着它盯两个文件。
  const editSource = readWebSource('features/settings/EditAcpModal.tsx');
  const envEditorSource = readWebSource('features/settings/acp/EnvRowsEditor.tsx');
  const authSource = readWebSource('features/settings/AcpAuthModal.tsx');
  assert.equal(/type=["']password["']/.test(editSource), false);
  assert.equal(/type=["']password["']/.test(envEditorSource), false);
  assert.equal(/type=["']password["']/.test(authSource), false);
  assert.ok(envEditorSource.includes('SecretInput'));
  assert.ok(authSource.includes('SecretInput'));
});

test('AcpAuthModalView 渲染方式选择、terminal waiting_code HTTPS 校验、pending、authorized 与 error', async () => {
  assert.equal(safeAcpAuthUrl('https://accounts.google.com/o/oauth2/auth'), 'https://accounts.google.com/o/oauth2/auth');
  assert.equal(safeAcpAuthUrl('javascript:alert(1)'), null);
  assert.equal(safeAcpAuthUrl('http://insecure.example.com'), null);

  const sorted = sortAcpAuthMethods([
    { id: 'oauth-business', name: 'Enterprise', type: 'agent' as const },
    { id: 'oauth-personal', name: 'Google', type: 'agent' as const },
    { id: 'terminal-login', name: 'Terminal', type: 'terminal' as const, args: ['--login'] },
  ]);
  assert.deepEqual(
    sorted.map((m) => m.id),
    ['terminal-login', 'oauth-personal', 'oauth-business'],
  );

  const selectHtml = await renderUi(
    h(AcpAuthModalView, {
      open: true,
      onOpenChange: noop,
      agentName: 'Google Antigravity',
      methods: READY_AGENT.authMethods,
      loadingMethods: false,
      attempt: null,
      selectedMethodId: null,
      code: '',
      submittingCode: false,
      error: null,
      onSelectMethod: noop,
      onCodeChange: noop,
      onSubmitCode: noop,
      onRetry: noop,
      onClose: noop,
    }),
  );
  assert.ok(selectHtml.includes('推荐'));
  const webIdx = selectHtml.indexOf('网页授权码登录（当前浏览器 / 远程 / 手机通用）');
  const serverIdx = selectHtml.indexOf('服务端本机浏览器登录（仅 pi-bot 运行在当前电脑时可用）');
  assert.ok(webIdx > -1 && serverIdx > -1 && webIdx < serverIdx);

  const pendingHtml = await renderUi(
    h(AcpAuthModalView, {
      open: true,
      onOpenChange: noop,
      agentName: 'Google Antigravity',
      methods: READY_AGENT.authMethods,
      loadingMethods: false,
      attempt: {
        attemptId: 'att-0',
        agentId: 'antigravity',
        methodId: 'oauth-personal',
        methodType: 'agent',
        status: 'pending',
        promptMessage: '正在拉起官方登录流程，请在新窗口中完成授权…',
      },
      selectedMethodId: 'oauth-personal',
      code: '',
      submittingCode: false,
      error: null,
      onSelectMethod: noop,
      onCodeChange: noop,
      onSubmitCode: noop,
      onRetry: noop,
      onClose: noop,
    }),
  );
  assert.ok(pendingHtml.includes('取消并切换其他登录方式'));

  const waitingHtml = await renderUi(
    h(AcpAuthModalView, {
      open: true,
      onOpenChange: noop,
      agentName: 'Google Antigravity',
      methods: READY_AGENT.authMethods,
      loadingMethods: false,
      attempt: {
        attemptId: 'att-1',
        agentId: 'antigravity',
        methodId: 'terminal-login',
        methodType: 'terminal',
        status: 'waiting_code',
        authorizationUrl: 'https://accounts.google.com/o/oauth2/auth?x=1',
      },
      selectedMethodId: 'terminal-login',
      code: '',
      submittingCode: false,
      error: null,
      onSelectMethod: noop,
      onCodeChange: noop,
      onSubmitCode: noop,
      onRetry: noop,
      onClose: noop,
    }),
  );
  assert.ok(waitingHtml.includes('打开官方授权页面'));
  assert.ok(waitingHtml.includes('https://accounts.google.com/o/oauth2/auth?x=1'));
  assert.ok(waitingHtml.includes('提交授权码'));

  const authedHtml = await renderUi(
    h(AcpAuthModalView, {
      open: true,
      onOpenChange: noop,
      agentName: 'Google Antigravity',
      methods: READY_AGENT.authMethods,
      loadingMethods: false,
      attempt: {
        attemptId: 'att-1',
        agentId: 'antigravity',
        methodId: 'terminal-login',
        methodType: 'terminal',
        status: 'authorized',
        promptMessage: '授权成功，ACP 智能体已就绪。',
      },
      selectedMethodId: 'terminal-login',
      code: '',
      submittingCode: false,
      error: null,
      onSelectMethod: noop,
      onCodeChange: noop,
      onSubmitCode: noop,
      onRetry: noop,
      onClose: noop,
    }),
  );
  assert.ok(authedHtml.includes('授权成功，ACP 智能体已就绪。'));

  const codexAuthHtml = await renderUi(
    h(AcpAuthModalView, {
      open: true,
      onOpenChange: noop,
      agentName: 'OpenAI Codex',
      methods: [
        { id: 'api-key', name: 'API Key', type: 'agent' as const },
        { id: 'chat-gpt', name: 'ChatGPT', type: 'agent' as const },
      ],
      loadingMethods: false,
      attempt: null,
      selectedMethodId: null,
      code: '',
      submittingCode: false,
      error: null,
      onSelectMethod: noop,
      onCodeChange: noop,
      onSubmitCode: noop,
      onRetry: noop,
      onClose: noop,
    }),
  );
  assert.ok(codexAuthHtml.includes('使用 API Key 认证（或沿用本机自定义服务商）'));
  assert.ok(codexAuthHtml.includes('ChatGPT 订阅账号登录'));
  assert.ok(codexAuthHtml.includes('~/.codex/config.toml'));

  const codebuddySorted = sortAcpAuthMethods([
    { id: 'iOA', name: 'Login with iOA', type: 'agent' },
    { id: 'external', name: 'Login with Google/Github', type: 'agent' },
    { id: 'internal', name: 'Login with WeChat', type: 'agent' },
    { id: 'selfhosted', name: 'Login with Enterprise Domain', type: 'agent' },
  ]);
  assert.deepEqual(
    codebuddySorted.map((m) => m.id),
    ['internal', 'external', 'iOA', 'selfhosted'],
  );

  const codebuddyAuthHtml = await renderUi(
    h(AcpAuthModalView, {
      open: true,
      onOpenChange: noop,
      agentName: 'CodeBuddy Code',
      methods: [
        { id: 'iOA', name: 'Login with iOA', type: 'agent' as const },
        { id: 'external', name: 'Login with Google/Github', type: 'agent' as const },
        { id: 'internal', name: 'Login with WeChat', type: 'agent' as const },
        { id: 'selfhosted', name: 'Login with Enterprise Domain', type: 'agent' as const },
      ],
      loadingMethods: false,
      attempt: null,
      selectedMethodId: null,
      code: '',
      submittingCode: false,
      error: null,
      onSelectMethod: noop,
      onCodeChange: noop,
      onSubmitCode: noop,
      onRetry: noop,
      onClose: noop,
    }),
  );
  const wechatIdx = codebuddyAuthHtml.indexOf('微信登录（CodeBuddy 中国版）');
  const intlIdx = codebuddyAuthHtml.indexOf('Google / GitHub 登录（CodeBuddy 国际版）');
  const ioaIdx = codebuddyAuthHtml.indexOf('腾讯 iOA 登录（CodeBuddy iOA 版）');
  const selfIdx = codebuddyAuthHtml.indexOf('企业私有部署域名登录（CodeBuddy）');
  assert.ok(wechatIdx > -1 && intlIdx > wechatIdx && ioaIdx > intlIdx && selfIdx > ioaIdx);
  assert.equal(codebuddyAuthHtml.includes('推荐优先使用第一项'), false);

  const codebuddyPendingHtml = await renderUi(
    h(AcpAuthModalView, {
      open: true,
      onOpenChange: noop,
      agentName: 'CodeBuddy Code',
      methods: [{ id: 'internal', name: 'Login with WeChat', type: 'agent' as const }],
      loadingMethods: false,
      attempt: {
        attemptId: 'cb-att-1',
        agentId: 'codebuddy',
        methodId: 'internal',
        methodType: 'agent',
        status: 'pending',
        authorizationUrl: 'https://copilot.tencent.com/login?platform=CLI&state=123',
        promptMessage: '请点击下方按钮在当前浏览器打开官方授权页面完成登录',
      },
      selectedMethodId: 'internal',
      code: '',
      submittingCode: false,
      error: null,
      onSelectMethod: noop,
      onCodeChange: noop,
      onSubmitCode: noop,
      onRetry: noop,
      onClose: noop,
    }),
  );
  assert.ok(codebuddyPendingHtml.includes('打开官方授权页面'));
  assert.ok(
    codebuddyPendingHtml.includes('https://copilot.tencent.com/login?platform=CLI&amp;state=123') ||
      codebuddyPendingHtml.includes('https://copilot.tencent.com/login?platform=CLI&state=123'),
  );

  const editCodebuddyHtml = await renderUi(
    h(EditAcpModal, {
      open: true,
      onOpenChange: noop,
      agent: {
        ...READY_AGENT,
        id: 'codebuddy',
        name: 'CodeBuddy Code',
        command: 'codebuddy',
        args: ['--acp'],
        models: [
          { id: 'hy4std', name: 'Hy4', description: 'x0.29 credits' },
          { id: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits' },
        ],
      },
      onSaved: noop,
    }),
  );
  assert.ok(editCodebuddyHtml.includes('Hy4 (0.29x)'));
  assert.ok(editCodebuddyHtml.includes('Hy4 flash (0x 免费)'));
});

test('Layer 2+3 前端交互: filterSlashMenuItems、getToolInputSummary 与 CreateBotModal 外部 ACP 直连模式', async () => {
  const allItems = filterSlashMenuItems({
    query: '/',
    actions: [{ command: '/new', label: '新话题', description: '新建' }],
    skills: [],
    acpAgents: [READY_AGENT],
  });
  const acpItem = allItems.find((i) => i.kind === 'acp-agent');
  assert.ok(acpItem, '斜杠根菜单应包含已启用的 ACP 智能体');
  assert.equal(acpItem.command, '/antigravity');

  const prefixItems = filterSlashMenuItems({
    query: '/anti',
    actions: [],
    skills: [],
    acpAgents: [READY_AGENT],
  });
  assert.equal(prefixItems.length, 1);
  assert.equal(prefixItems[0].command, '/antigravity');

  const colonPrefixItems = filterSlashMenuItems({
    query: '/acp:',
    actions: [],
    skills: [],
    acpAgents: [READY_AGENT],
  });
  assert.equal(colonPrefixItems.length, 1);
  assert.equal(colonPrefixItems[0].command, '/antigravity');

  const summary = getToolInputSummary('acp_run', {
    agent: 'antigravity',
    model: 'gemini-4-neon',
    prompt: '排查为什么启动变慢了',
  });
  assert.ok(summary.includes('antigravity (gemini-4-neon)'));
  assert.ok(summary.includes('排查为什么启动变慢了'));

  const modalHtml = await renderUi(
    h(CreateBotModal, {
      open: true,
      onOpenChange: noop,
      groups: [],
      templates: [],
      acpAgents: [READY_AGENT],
      onCreate: async () => {},
    }),
  );
  assert.ok(modalHtml.includes('标准智能体'));
  assert.ok(modalHtml.includes('外部 ACP 直连'));

  const directControlsHtml = await renderUi(
    h(AcpDirectControls, {
      activeBot: {
        id: 'bot-acp',
        name: 'Antigravity',
        acpAgentId: 'antigravity',
        acpModel: 'gemini-4-hydrogen',
        acpThinkingLevel: 'high',
      },
      linkedAcpAgent: READY_AGENT,
      onUpdateBot: async () => {},
      onRefreshModels: noop,
      onOpenAcpSettings: noop,
    }),
  );
  assert.equal(directControlsHtml.includes('ACP · Google Antigravity'), false, '不再显示 ACP 前缀');
  assert.equal(directControlsHtml.includes('>ACP<'), false, '窄屏下不再显示 ACP 字样，而是显示具体平台');
  assert.ok(directControlsHtml.includes('Google Antigravity'));
  assert.ok(directControlsHtml.includes('flex-nowrap'), 'ACP 底部控制条应保持单行不折行');
  assert.equal(directControlsHtml.includes('flex-wrap'), false, 'ACP 底部控制条不应折成两行');
  assert.ok(directControlsHtml.includes('sm:hidden max-w-[96px] truncate">agy</span>'), '窄屏下应将 antigravity 简写为 agy');
  assert.equal(directControlsHtml.includes('>antigravity</span>'), false, '输入框平台短标签不再完整显示 antigravity');
  assert.ok(directControlsHtml.includes('hidden sm:inline truncate">Google Antigravity</span>'), '桌面端展示完整平台名称');
  assert.ok(
    directControlsHtml.includes('aria-label="Google Antigravity（前往「设置 → ACP 智能体」管理外部智能体）"') &&
      directControlsHtml.includes('title="Google Antigravity（前往「设置 → ACP 智能体」管理外部智能体）"'),
    '按钮 aria-label 与 title 仍保留完整平台名称',
  );

  const unlinkedAgyControlsHtml = await renderUi(
    h(AcpDirectControls, {
      activeBot: {
        id: 'bot-agy-raw',
        name: '平台维护-Gemini',
        acpAgentId: ' Antigravity ',
      },
      onUpdateBot: async () => {},
      onOpenAcpSettings: noop,
    }),
  );
  assert.ok(unlinkedAgyControlsHtml.includes('sm:hidden max-w-[96px] truncate">agy</span>'), '未关联状态时窄屏仍按别名显示 agy');
  assert.ok(unlinkedAgyControlsHtml.includes('hidden sm:inline truncate">Antigravity</span>'), '未关联状态时桌面端保留原始平台 ID');
  assert.ok(
    unlinkedAgyControlsHtml.includes('aria-label="Antigravity（前往「设置 → ACP 智能体」管理外部智能体）"') &&
      unlinkedAgyControlsHtml.includes('title="Antigravity（前往「设置 → ACP 智能体」管理外部智能体）"'),
    '未关联状态时 aria-label 与 title 仍保留完整平台 ID',
  );

  const codexControlsHtml = await renderUi(
    h(AcpDirectControls, {
      activeBot: {
        id: 'bot-codex',
        name: 'OpenAI Codex',
        acpAgentId: 'codex',
        acpModel: 'grok/grok-4.7',
        acpThinkingLevel: 'xhigh',
      },
      linkedAcpAgent: {
        ...READY_AGENT,
        id: 'codex',
        name: 'OpenAI Codex',
        models: [
          {
            id: 'opencode-go/deepseek-v4.1-flash',
            name: 'DeepSeek',
            thinkingLevels: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
              { id: 'max', name: 'Max' },
            ],
          },
          {
            id: 'grok/grok-4.7',
            name: 'Grok 4.7',
            thinkingLevels: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
              { id: 'xhigh', name: 'Xhigh' },
            ],
          },
        ],
        thinkingLevels: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
      },
      onUpdateBot: async () => {},
      onRefreshModels: noop,
      onOpenAcpSettings: noop,
    }),
  );
  assert.equal(codexControlsHtml.includes('>ACP<'), false);
  assert.ok(codexControlsHtml.includes('>codex</span>'), '窄屏下 Codex Bot 应显示 codex');
  assert.ok(codexControlsHtml.includes('>OpenAI Codex</span>'), '桌面端应显示 OpenAI Codex');
  assert.ok(codexControlsHtml.includes('Grok 4.7'));
  assert.ok(codexControlsHtml.includes('Xhigh'), '选中 Grok 4.7 时应按该模型自己的思考等级展示 Xhigh');

  const sidebarAcpHtml = await renderUi(
    h(SidebarBotRow, {
      bot: {
        id: 'bot-codex',
        name: 'OpenAI Codex',
        acpAgentId: 'codex',
      },
      isActive: false,
      running: false,
      unread: 0,
      pendingApprovalsCount: 0,
      botSchedules: [],
      onSelect: noop,
      menuContent: null,
    }),
  );
  assert.equal(sidebarAcpHtml.includes('>ACP<'), false, '侧栏 Bot 行不再显示 ACP 标签');
  assert.ok(sidebarAcpHtml.includes('>codex</span>'), '侧栏 Bot 行应显示对应平台 codex');
  assert.ok(directControlsHtml.includes('min-w-0 max-w-full'), 'ACP 模型触发按钮应允许在单行内收缩截断');
  assert.ok(directControlsHtml.includes('aria-label="选择 ACP 模型与思考深度"'));
  assert.ok(directControlsHtml.includes('Gemini 4 Hydrogen'));
  assert.ok(directControlsHtml.includes('High'));
  assert.equal(directControlsHtml.includes('<select'), false);

  const defaultControlsHtml = await renderUi(
    h(AcpDirectControls, {
      activeBot: {
        id: 'bot-acp',
        name: 'Antigravity',
        acpAgentId: 'antigravity',
      },
      linkedAcpAgent: READY_AGENT,
      probing: true,
      onUpdateBot: async () => {},
      onRefreshModels: noop,
      onOpenAcpSettings: noop,
    }),
  );
  // 已有缓存模型时，即使后台仍在刷新，也不隐藏选择器
  assert.ok(defaultControlsHtml.includes('账号默认模型'));
  assert.ok(defaultControlsHtml.includes('aria-label="选择 ACP 模型与思考深度"'));
  assert.ok(defaultControlsHtml.includes('animate-spin'));
  assert.equal(defaultControlsHtml.includes('同步模型中'), false);

  const unauthedControlsHtml = await renderUi(
    h(AcpDirectControls, {
      activeBot: { id: 'bot-acp', name: 'Antigravity', acpAgentId: 'agy-unauthed' },
      linkedAcpAgent: NEEDS_AUTH_AGENT,
      onUpdateBot: async () => {},
      onOpenAcpSettings: noop,
    }),
  );
  assert.ok(unauthedControlsHtml.includes('去授权'));
  assert.equal(unauthedControlsHtml.includes('选择 ACP 模型与思考深度'), false);

  const probingUncachedHtml = await renderUi(
    h(AcpDirectControls, {
      activeBot: { id: 'bot-acp', name: 'Antigravity', acpAgentId: 'antigravity' },
      linkedAcpAgent: { ...READY_AGENT, models: [], thinkingLevels: [] },
      probing: true,
      onUpdateBot: async () => {},
      onOpenAcpSettings: noop,
    }),
  );
  // 无缓存模型且探测中：只显示旋转 loading 图标，不显示「同步模型中…」文字
  assert.ok(probingUncachedHtml.includes('animate-spin'));
  assert.ok(probingUncachedHtml.includes('aria-label="正在同步模型"'));
  assert.equal(probingUncachedHtml.includes('同步模型中'), false);

  const chatInputBarSource = readWebSource('features/chat/ChatInputBar.tsx');
  assert.equal(chatInputBarSource.includes('primaryAcpAgent'), false);
  assert.equal(chatInputBarSource.includes('ACP · ${enabledAcpAgents.length}'), false);
  assert.equal(chatInputBarSource.includes('同步模型中'), false);
  assert.ok(chatInputBarSource.includes('acpAgents={isAcpDirectBot ? undefined : enabledAcpAgents}'));
});

test('工作台 RuntimeSection：ACP Bot 仅保留上下文窗口与按需订阅额度入口，隐藏不支持的运行指标/轮次/提示词/压缩', async () => {
  const sampleLive = {
    conversationId: 'conv-acp-1',
    running: false,
    turns: 0,
    maxTurns: 200,
    contextTokens: 44_700,
    contextWindow: 1_049_000,
    metrics: { lastTtftMs: 1200, lastTps: 45, cacheHitPct: 80 },
  };
  const acpHtml = await renderUi(
    h(RuntimeSection, {
      liveState: sampleLive,
      botId: 'bot-acp',
      isAcpBot: true,
      acpAgentId: 'antigravity',
      developerMode: true,
    }),
  );
  assert.ok(acpHtml.includes('上下文窗口'));
  assert.ok(acpHtml.includes('订阅额度'));
  assert.ok(acpHtml.includes('aria-label="查看订阅额度"'));
  assert.equal(acpHtml.includes('工具轮次'), false);
  assert.equal(acpHtml.includes('本轮提示词'), false);
  assert.equal(acpHtml.includes('系统提示词'), false);
  assert.equal(acpHtml.includes('上下文压缩'), false);
  assert.equal(acpHtml.includes('TTFT'), false);
  assert.equal(acpHtml.includes('TPS'), false);

  const codexRuntimeHtml = await renderUi(
    h(RuntimeSection, {
      liveState: sampleLive,
      botId: 'bot-codex',
      isAcpBot: true,
      acpAgentId: 'codex',
      supportsAcpUsage: false,
      developerMode: true,
    }),
  );
  assert.ok(codexRuntimeHtml.includes('上下文窗口'));
  assert.equal(codexRuntimeHtml.includes('订阅额度'), false);
  assert.equal(codexRuntimeHtml.includes('aria-label="查看订阅额度"'), false);

  const nativeHtml = await renderUi(
    h(RuntimeSection, {
      liveState: sampleLive,
      botId: 'bot-native',
      isAcpBot: false,
      developerMode: true,
    }),
  );
  assert.ok(nativeHtml.includes('上下文窗口'));
  assert.ok(nativeHtml.includes('工具轮次'));
  assert.ok(nativeHtml.includes('上下文压缩'));
  assert.equal(nativeHtml.includes('订阅额度'), false);
});

test('AcpUsageQuota：格式化工具函数、三种状态渲染与 AcpTabView 卡片额度入口', async () => {
  assert.equal(formatQuotaPercent(0.955166), '96%');
  assert.equal(formatQuotaPercent(1.5), '100%');
  assert.equal(formatQuotaPercent(-0.2), '0%');
  assert.equal(formatQuotaWindowLabel({ window: '5h', name: 'Five Hour Limit Remaining' }), '5 小时剩余');
  assert.equal(formatQuotaWindowLabel({ window: 'weekly', name: 'Weekly Limit Remaining' }), '每周剩余');
  assert.equal(quotaBarColorClass(0.8), 'bg-[var(--accent-brand)]');
  assert.equal(quotaBarColorClass(0.25), 'bg-amber-500');
  assert.equal(quotaBarColorClass(0.1), 'bg-rose-500');

  const baseNow = Date.parse('2026-12-01T14:00:00Z');
  assert.equal(formatQuotaResetCountdown('2026-12-01T14:08:00Z', baseNow), '8 分钟后刷新');
  assert.equal(formatQuotaResetCountdown('2026-12-01T14:00:30Z', baseNow), '即将刷新');
  assert.equal(formatQuotaResetCountdown('2026-12-03T17:00:00Z', baseNow), '2 天 3 小时后刷新');

  const idleHtml = await renderUi(h(AcpUsageQuota, { agentId: 'antigravity', variant: 'inspector' }));
  assert.ok(idleHtml.includes('订阅额度'));
  assert.ok(idleHtml.includes('查看额度'));

  const loadedHtml = await renderUi(
    h(AcpUsageQuota, {
      agentId: 'antigravity',
      variant: 'inspector',
      initialState: {
        loading: false,
        error: null,
        usage: {
          agentId: 'antigravity',
          checkedAt: Date.now(),
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remainingFraction: 0.955,
                  resetTime: new Date(Date.now() + 8 * 60_000).toISOString(),
                },
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remainingFraction: 0.988,
                  resetTime: new Date(Date.now() + 6 * 86_400_000 + 19 * 3_600_000).toISOString(),
                },
              ],
            },
          ],
        },
      },
    }),
  );
  assert.ok(loadedHtml.includes('Gemini Models'));
  assert.ok(loadedHtml.includes('5 小时剩余'));
  assert.ok(loadedHtml.includes('96%'));
  assert.ok(loadedHtml.includes('每周剩余'));
  assert.ok(loadedHtml.includes('99%'));
  assert.ok(loadedHtml.includes('aria-label="刷新订阅额度"'));

  const errHtml = await renderUi(
    h(AcpUsageQuota, {
      agentId: 'antigravity',
      variant: 'inspector',
      initialState: { loading: false, usage: null, error: '查询额度超时' },
    }),
  );
  assert.ok(errHtml.includes('查询额度超时'));

  const tabHtml = await renderUi(
    h(AcpTabView, {
      agents: [READY_AGENT],
      loading: false,
      refreshing: false,
      error: null,
      testingId: null,
      togglingId: null,
      logoutId: null,
      addingPresetId: null,
      testResultMsg: {},
      onRefresh: noop,
      onAdd: noop,
      onAddPreset: noop,
      onEdit: noop,
      onDelete: noop,
      onToggleEnabled: noop,
      onTest: noop,
      onAuthLogin: noop,
      onAuthLogout: noop,
    }),
  );
  assert.ok(tabHtml.includes('aria-label="查看订阅额度"'));
  assert.ok(tabHtml.includes('<span>额度</span>'));

  const codexTabHtml = await renderUi(
    h(AcpTabView, {
      agents: [
        {
          ...READY_AGENT,
          id: 'codex',
          name: 'OpenAI Codex',
          command: 'codex-acp',
          args: [],
          supportsUsage: false,
          authMethods: [
            { id: 'api-key', name: 'API Key', type: 'agent' as const },
            { id: 'chat-gpt', name: 'ChatGPT', type: 'agent' as const },
          ],
          models: [{ id: 'gpt-5', name: 'GPT-5' }],
        },
      ],
      loading: false,
      refreshing: false,
      error: null,
      testingId: null,
      togglingId: null,
      logoutId: null,
      addingPresetId: null,
      testResultMsg: {},
      onRefresh: noop,
      onAdd: noop,
      onQuickAdd: noop,
      onEdit: noop,
      onDelete: noop,
      onToggleEnabled: noop,
      onTest: noop,
      onAuthLogin: noop,
      onAuthLogout: noop,
    }),
  );
  assert.ok(codexTabHtml.includes('已就绪'));
  assert.ok(codexTabHtml.includes('OpenAI Codex'));
  assert.equal(codexTabHtml.includes('aria-label="查看订阅额度"'), false);
  assert.equal(codexTabHtml.includes('<span>额度</span>'), false);
  assert.ok(codexTabHtml.includes('还可快速接入官方预设'));
  assert.ok(codexTabHtml.includes('Google Antigravity'));
});

test('SidebarBotRow：ACP 平台标签移至名称下方副标题行，并将 antigravity 简写为小写 agy', async () => {
  assert.equal(formatAcpSidebarLabel, formatAcpPlatformLabel, '侧栏与输入框应共用同一个 ACP 短名函数');
  assert.equal(formatAcpSidebarLabel('antigravity'), 'agy');
  assert.equal(formatAcpSidebarLabel(' Antigravity '), 'agy');
  assert.equal(formatAcpSidebarLabel('codex'), 'codex');
  assert.equal(formatAcpSidebarLabel('codebuddy'), 'codebuddy');
  // 自定义 ACP id 恰好是构造函数名时，不能被原型链上的 constructor 覆盖。
  assert.equal(formatAcpSidebarLabel('constructor'), 'constructor');
  assert.equal(formatAcpSidebarLabel('   '), '');
  assert.equal(formatAcpSidebarLabel(undefined), '');

  const agyHtml = await renderUi(
    h(SidebarBotRow, {
      bot: {
        id: 'bot-agy',
        name: '平台维护-Gemini',
        acpAgentId: 'antigravity',
      },
      isActive: true,
      running: false,
      unread: 0,
      pendingApprovalsCount: 0,
      botSchedules: [],
      onSelect: noop,
      menuContent: null,
    }),
  );
  assert.ok(agyHtml.includes('>平台维护-Gemini</span>'));
  assert.ok(agyHtml.includes('>agy</span>'), 'antigravity 应简写为小写 agy');
  assert.equal(agyHtml.includes('>antigravity</span>'), false, '侧栏行不再完整显示 antigravity');
  assert.ok(agyHtml.includes('title="外部平台 · antigravity"'), '悬停提示仍保留完整平台 ID');
  const subtitleStart = agyHtml.indexOf('data-bot-subtitle="true"');
  const nameIdx = agyHtml.indexOf('>平台维护-Gemini</span>');
  const agyIdx = agyHtml.indexOf('>agy</span>');
  const idleIdx = agyHtml.indexOf('>空闲</span>');
  assert.ok(nameIdx > -1 && subtitleStart > nameIdx, '副标题行应位于 Bot 名称之后');
  assert.ok(agyIdx > subtitleStart && idleIdx > agyIdx, '平台短名应与状态同行且位于状态之前（agy · 空闲）');

  const codebuddyRunningUnreadHtml = await renderUi(
    h(SidebarBotRow, {
      bot: {
        id: 'bot-cb',
        name: '平台维护-DEV-CodeBuddy',
        acpAgentId: 'codebuddy',
      },
      isActive: false,
      running: true,
      unread: 3,
      pendingApprovalsCount: 0,
      botSchedules: [],
      onSelect: noop,
      menuContent: null,
    }),
  );
  const cbSubtitleStart = codebuddyRunningUnreadHtml.indexOf('data-bot-subtitle="true"');
  const cbUnreadIdx = codebuddyRunningUnreadHtml.indexOf('>3</span>');
  const cbTagIdx = codebuddyRunningUnreadHtml.indexOf('>codebuddy</span>');
  const cbNeedsIdx = codebuddyRunningUnreadHtml.indexOf('>需要你处理</span>');
  assert.ok(cbUnreadIdx > -1 && cbUnreadIdx < cbSubtitleStart, '未读徽标应仍保留在名称行右侧');
  assert.ok(cbTagIdx > cbSubtitleStart && cbNeedsIdx > cbTagIdx, 'codebuddy 与需要你处理应位于副标题行');
  assert.ok(codebuddyRunningUnreadHtml.includes('正在思考与回复…'));

  const plainHtml = await renderUi(
    h(SidebarBotRow, {
      bot: {
        id: 'bot-plain',
        name: '平台维护',
      },
      isActive: false,
      running: true,
      unread: 0,
      pendingApprovalsCount: 0,
      botSchedules: [],
      onSelect: noop,
      menuContent: null,
    }),
  );
  assert.equal(plainHtml.includes('data-bot-acp-label='), false, '普通 Bot 不渲染外部平台短名');
  assert.equal(plainHtml.includes('>·</span>'), false, '普通 Bot 副标题行不应多出分隔点');
  assert.ok(plainHtml.includes('>正在思考与回复…</span>'));
});

test('startAcpAuthPolling 在 document 隐藏早退时续上轮询链，恢复可见与 visibilitychange 均可收口', async () => {
  const createFakeDoc = (initialState: 'hidden' | 'visible') => {
    const listeners = new Set<() => void>();
    return {
      visibilityState: initialState as string,
      addEventListener(_type: 'visibilitychange', fn: () => void) {
        listeners.add(fn);
      },
      removeEventListener(_type: 'visibilitychange', fn: () => void) {
        listeners.delete(fn);
      },
      emitVisibilityChange() {
        for (const fn of listeners) fn();
      },
      listenerCount: () => listeners.size,
    };
  };

  // 1. hidden 期间不打请求，但定时器链不断；仅将 visibilityState 切回 visible（不触发 visibilitychange）仍能续上并收口
  const doc1 = createFakeDoc('hidden');
  let polls1 = 0;
  let authorizedView1: any = null;
  const updates1: string[] = [];
  const stop1 = startAcpAuthPolling({
    intervalMs: 20,
    doc: doc1,
    poll: async () => {
      polls1 += 1;
      if (polls1 === 1) {
        return { attemptId: 'a1', agentId: 'codebuddy', methodId: 'internal', methodType: 'agent', status: 'pending' };
      }
      return { attemptId: 'a1', agentId: 'codebuddy', methodId: 'internal', methodType: 'agent', status: 'authorized' };
    },
    onUpdate: (v) => updates1.push(v.status),
    onAuthorized: (v) => {
      authorizedView1 = v;
    },
    onTerminal: () => {},
    onExpired: () => {},
  });

  try {
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(polls1, 0, 'hidden 期间不应发起轮询请求');

    doc1.visibilityState = 'visible';
    const deadline1 = Date.now() + 1000;
    while (Date.now() < deadline1 && !authorizedView1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(authorizedView1?.status, 'authorized');
    assert.deepEqual(updates1, ['pending']);
    assert.equal(polls1, 2);
  } finally {
    stop1();
    assert.equal(doc1.listenerCount(), 0);
  }

  // 2. visibilitychange 切回 visible 时立即触发一次轮询收口
  const doc2 = createFakeDoc('hidden');
  let polls2 = 0;
  let authorizedView2: any = null;
  const stop2 = startAcpAuthPolling({
    intervalMs: 5000,
    doc: doc2,
    poll: async () => {
      polls2 += 1;
      return { attemptId: 'a2', agentId: 'codebuddy', methodId: 'internal', methodType: 'agent', status: 'authorized' };
    },
    onUpdate: () => {},
    onAuthorized: (v) => {
      authorizedView2 = v;
    },
    onTerminal: () => {},
    onExpired: () => {},
  });

  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(polls2, 0);
    doc2.visibilityState = 'visible';
    doc2.emitVisibilityChange();
    const deadline2 = Date.now() + 1000;
    while (Date.now() < deadline2 && !authorizedView2) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(authorizedView2?.status, 'authorized');
    assert.equal(polls2, 1);
  } finally {
    stop2();
    assert.equal(doc2.listenerCount(), 0);
  }
});
