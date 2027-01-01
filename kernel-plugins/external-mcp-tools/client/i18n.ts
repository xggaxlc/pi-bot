import { createPluginI18n, type UiLocale } from 'pi-bot/client';

export interface ExternalMcpToolsCopy {
  tabLabel: string;
  title: string;
  subtitle: string;
  masterTitle: string;
  masterDesc: string;
  statusActive: string;
  statusOff: string;
  syncNote: string;
  refresh: string;
  saving: string;
  saveError: string;
  loadError: string;
  rootsTitle: string;
  rootsDesc: string;
  rootsEmpty: string;
  secretsNotice: string;
  noApprovalNotice: string;
  rootPathPlaceholder: string;
  rootLabelPlaceholder: string;
  modeRo: string;
  modeRw: string;
  addRoot: string;
  removeRoot: string;
  timeoutTitle: string;
  timeoutDesc: string;
  timeoutUnit: string;
  saveTimeout: string;
  toolsTitle: string;
  enableGroup: string;
  disableGroup: string;
  riskRead: string;
  riskWrite: string;
  requiresRo: string;
  requiresRw: string;
}

const ZH: ExternalMcpToolsCopy = {
  tabLabel: '外部 MCP 工具',
  title: '外部 MCP 工具',
  subtitle: '管理 /mcp 外部接入授权与向 Gemini App、Claude Code、Codex 等客户端开放的扩展工具。',
  masterTitle: '总开关',
  masterDesc: '用于临时关闭全部扩展工具。关闭时 /mcp 仅暴露平台内置的 Bot 协作工具，下面的所有扩展工具一律不可见且拒绝调用。',
  statusActive: '已开放',
  statusOff: '未开放',
  syncNote: '开关修改立即在服务端生效；Gemini App 等客户端按需刷新或重连即可同步最新工具清单。',
  refresh: '刷新工具设置',
  saving: '保存中…',
  saveError: '保存失败',
  loadError: '加载设置失败',
  rootsTitle: '允许访问的本地目录白名单',
  rootsDesc: '白名单对本地文件工具（list_dir / read / grep / glob / write / edit）严格限制访问范围；对本机 bash 仅决定起始工作目录（cwd），不限制命令本身可访问的范围。白名单为空时一律拒绝执行。',
  rootsEmpty: '尚未配置任何允许目录。添加目录后再开启文件读写或 bash 工具。',
  secretsNotice: '安全边界：文件工具对 secrets/ 与 auth.password 始终硬拒绝；但开启 bash 等于交出当前系统用户的全部权限（白名单只决定起始目录，字面凭据路径扫描无法拦住 cd / 变量拼接等绕过）。每次调用都会写入平台审计日志。',
  noApprovalNotice: '风险提示：启用插件后，总开关与只读工具默认开启，已授权的客户端默认就能读取浏览器当前页面、技能、Bot 记忆和历史对话（本地文件工具在添加白名单目录前仍一律拒绝）；写入类工具默认关闭，需逐个开启。外部 MCP 工具不走 Bot 安全预设与逐次审批卡，调用将直接执行；开启 bash 等同交出当前系统用户的全部权限，开启 remote_bash / browser_* / platform_mcp_call 也会直接操作对应远端、浏览器或外部 MCP 服务。',
  rootPathPlaceholder: '输入绝对路径，例如 /Users/me/projects/notes',
  rootLabelPlaceholder: '备注名称（可选）',
  modeRo: '只读 (ro)',
  modeRw: '可读写 (rw)',
  addRoot: '添加目录',
  removeRoot: '移除',
  timeoutTitle: '本机命令默认超时',
  timeoutDesc: 'bash / remote_bash 未显式传入 timeout 时使用的默认秒数（范围 5–120 秒）。',
  timeoutUnit: '秒',
  saveTimeout: '保存超时',
  toolsTitle: '工具分组开关',
  enableGroup: '全开',
  disableGroup: '全关',
  riskRead: '只读',
  riskWrite: '写入',
  requiresRo: '需白名单目录',
  requiresRw: '需 rw 白名单目录',
};

const EN: ExternalMcpToolsCopy = {
  tabLabel: 'External MCP Tools',
  title: 'External MCP Tools',
  subtitle: 'Manage /mcp OAuth access and extra tools exposed to Gemini App, Claude Code, Codex, and other clients.',
  masterTitle: 'Master Switch',
  masterDesc: 'Temporarily disables all extension tools. When off, /mcp exposes only built-in Bot collaboration tools; all tools below stay hidden and reject calls.',
  statusActive: 'Active',
  statusOff: 'Off',
  syncNote: 'Changes take effect immediately on the server. Refresh or reconnect in Gemini App to sync the tool list.',
  refresh: 'Refresh tool settings',
  saving: 'Saving…',
  saveError: 'Failed to save',
  loadError: 'Failed to load settings',
  rootsTitle: 'Allowed Local Directories',
  rootsDesc: 'Strictly confines local file tools (list_dir / read / grep / glob / write / edit) to these roots. For local bash, roots only choose the starting working directory (cwd) and do not sandbox the command. An empty allowlist denies local file/shell calls.',
  rootsEmpty: 'No allowed directories configured yet. Add one before enabling file or bash tools.',
  secretsNotice: 'Security boundary: file tools unconditionally deny secrets/ and auth.password; however, enabling bash grants the full permissions of the current OS user (roots only choose the initial cwd, and literal secret-path scanning cannot stop cd/variable bypasses). Every call is recorded in the audit log.',
  noApprovalNotice: 'Risk warning: Enabling this plugin turns on the master switch and read-only tools by default, allowing authorized clients to read the current browser page, skills, Bot memory, and conversation history (local file tools still deny everything until an allowlisted directory is added). Write tools stay off by default and must be enabled individually. External MCP tools bypass Bot security presets and per-call approval cards; enabling bash grants the full OS user’s permissions, and remote_bash, browser_*, and platform_mcp_call act directly on their targets.',
  rootPathPlaceholder: 'Absolute path, e.g. /Users/me/projects/notes',
  rootLabelPlaceholder: 'Label (optional)',
  modeRo: 'Read-only (ro)',
  modeRw: 'Read-write (rw)',
  addRoot: 'Add directory',
  removeRoot: 'Remove',
  timeoutTitle: 'Default Command Timeout',
  timeoutDesc: 'Default timeout in seconds for bash / remote_bash when omitted (5–120s).',
  timeoutUnit: 's',
  saveTimeout: 'Save timeout',
  toolsTitle: 'Tool Switches',
  enableGroup: 'Enable all',
  disableGroup: 'Disable all',
  riskRead: 'Read',
  riskWrite: 'Write',
  requiresRo: 'Needs allowlisted root',
  requiresRw: 'Needs rw root',
};

const externalMcpToolsI18n = createPluginI18n<keyof ExternalMcpToolsCopy>({
  'zh-Hans': ZH,
  'zh-Hant': ZH,
  en: EN,
});
const EXTERNAL_MCP_COPY_KEYS = Object.keys(ZH) as Array<keyof ExternalMcpToolsCopy>;
function buildExternalMcpCopy(locale: UiLocale): ExternalMcpToolsCopy {
  const out = {} as ExternalMcpToolsCopy;
  for (const key of EXTERNAL_MCP_COPY_KEYS) {
    out[key] = externalMcpToolsI18n.t(key, undefined, locale);
  }
  return out;
}
const EXTERNAL_MCP_COPY_CACHE: Record<UiLocale, ExternalMcpToolsCopy> = {
  'zh-Hans': buildExternalMcpCopy('zh-Hans'),
  'zh-Hant': buildExternalMcpCopy('zh-Hant'),
  en: buildExternalMcpCopy('en'),
};

export function getCopy(locale: UiLocale | string): ExternalMcpToolsCopy {
  return locale === 'en' ? EXTERNAL_MCP_COPY_CACHE.en : EXTERNAL_MCP_COPY_CACHE['zh-Hans'];
}
