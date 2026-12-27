import type { UiLocale } from 'pi-bot/client';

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
  title: '外部 MCP 工具箱',
  subtitle: '控制哪些扩展工具通过现有 OAuth 2.1 的 /mcp 端点开放给 Gemini App、Claude Code、Codex 等外部客户端。',
  masterTitle: '总开关（默认关闭）',
  masterDesc: '关闭时 /mcp 仅暴露平台内置的 8 个 Bot 协作工具，下面的所有扩展工具一律不可见且拒绝调用。',
  statusActive: '已开放',
  statusOff: '未开放',
  syncNote: '开关修改立即在服务端生效；Gemini App 等客户端按需刷新或重连即可同步最新工具清单。',
  refresh: '刷新',
  saving: '保存中…',
  saveError: '保存失败',
  loadError: '加载设置失败',
  rootsTitle: '允许访问的本地目录白名单',
  rootsDesc: '本地文件与本机命令工具仅能访问此处登记的目录；白名单为空时一律拒绝执行。',
  rootsEmpty: '尚未配置任何允许目录。添加目录后再开启文件读写或 bash 工具。',
  secretsNotice: '安全底线：无论白名单如何配置，secrets/ 与 auth.password 始终硬拒绝，且每次调用都会写入平台审计日志。',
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
  title: 'External MCP Toolbox',
  subtitle: 'Control which extra tools are exposed on the OAuth 2.1 /mcp endpoint to Gemini App, Claude Code, Codex, and other clients.',
  masterTitle: 'Master Switch (Off by Default)',
  masterDesc: 'When off, /mcp exposes only the 8 built-in Bot tools. All toolbox tools stay hidden and reject calls.',
  statusActive: 'Active',
  statusOff: 'Off',
  syncNote: 'Changes take effect immediately on the server. Refresh or reconnect in Gemini App to sync the tool list.',
  refresh: 'Refresh',
  saving: 'Saving…',
  saveError: 'Failed to save',
  loadError: 'Failed to load settings',
  rootsTitle: 'Allowed Local Directories',
  rootsDesc: 'Local file and shell tools can only access directories listed here. An empty allowlist denies all access.',
  rootsEmpty: 'No allowed directories configured yet. Add one before enabling file or bash tools.',
  secretsNotice: 'Hard boundary: secrets/ and auth.password are always denied regardless of allowlist rules, and every call is audited.',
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

export function getCopy(locale: UiLocale | string): ExternalMcpToolsCopy {
  return locale === 'en' ? EN : ZH;
}
