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
const { AcpAuthModalView, safeAcpAuthUrl, sortAcpAuthMethods } = await importWeb<{
  AcpAuthModalView: any;
  safeAcpAuthUrl: (raw?: string) => string | null;
  sortAcpAuthMethods: (methods: any[]) => any[];
}>('features/settings/AcpAuthModal');
const { filterSlashMenuItems } = await importWeb<{
  filterSlashMenuItems: (params: any) => any[];
}>('lib/slashCommands');
const { getToolInputSummary } = await importWeb<{
  getToolInputSummary: (toolName?: string, toolArgs?: Record<string, unknown>) => string;
}>('lib/toolDisplay');
const { CreateBotModal } = await importWeb<{ CreateBotModal: any }>('components/CreateBotModal');
const { AcpDirectControls } = await importWeb<{ AcpDirectControls: any }>('features/chat/ChatInputBar');
const { RuntimeSection } = await importWeb<{ RuntimeSection: any }>('features/inspector/RuntimeSection');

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

test('ACP 预设列表仅保留已实测的 Antigravity', () => {
  assert.deepEqual(
    ACP_PRESETS.map((p) => p.id),
    ['antigravity'],
  );
  // Antigravity 用户协议：只能用**未修改的**官方 harness，因此预设必须是 `agy acp`（正式 ACP 入口），
  // 不能加绕过 runtime 的参数。
  const antigravity = ACP_PRESETS[0];
  assert.equal(antigravity.command, 'agy');
  assert.deepEqual(antigravity.args, ['acp']);
  assert.equal(antigravity.args.some((arg) => /token|oauth|proxy|api[-_]?key/i.test(arg)), false);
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
  // 信任模型要写在页面上，不能只在代码注释里：高信任委派 + 不委派机密 + 授权不共享
  assert.ok(emptyHtml.includes('当前用户身份'));
  assert.ok(emptyHtml.includes('需要你审批'));
  assert.ok(emptyHtml.includes('密钥'));
  assert.ok(emptyHtml.includes('不要多人共享'));
  assert.ok(emptyHtml.includes('agy acp'));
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
  // 预设自带 auto_allow：风险提示必须出现在保存按钮旁边
  assert.ok(createHtml.includes('当前用户身份'));
  assert.ok(createHtml.includes('只在完全信任这个 CLI 时使用'));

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
  assert.ok(editHtml.includes('高级设置'));
  assert.ok(editHtml.includes('<select id="acp-model"'));
  assert.ok(editHtml.includes('留空用账号默认'));
  assert.ok(editHtml.includes('Gemini 4 Neon'));
  assert.ok(editHtml.includes('<select id="acp-thinking"'));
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

  const editSource = readWebSource('features/settings/EditAcpModal.tsx');
  const authSource = readWebSource('features/settings/AcpAuthModal.tsx');
  assert.equal(/type=["']password["']/.test(editSource), false);
  assert.equal(/type=["']password["']/.test(authSource), false);
  assert.ok(editSource.includes('SecretInput'));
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
  assert.ok(directControlsHtml.includes('ACP · Google Antigravity'));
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

test('工作台 RuntimeSection：ACP Bot 仅保留上下文窗口，隐藏不支持的运行指标/轮次/提示词/压缩', async () => {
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
      developerMode: true,
    }),
  );
  assert.ok(acpHtml.includes('上下文窗口'));
  assert.equal(acpHtml.includes('工具轮次'), false);
  assert.equal(acpHtml.includes('本轮提示词'), false);
  assert.equal(acpHtml.includes('系统提示词'), false);
  assert.equal(acpHtml.includes('上下文压缩'), false);
  assert.equal(acpHtml.includes('TTFT'), false);
  assert.equal(acpHtml.includes('TPS'), false);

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
});
