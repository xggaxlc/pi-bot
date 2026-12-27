import {
  callPlatformMcpTool,
  executeRemoteBash,
  formatEnvListText,
  getBrowserExtToolDefinitions,
  getCodingToolDefinitions,
  listPlatformMcpTools,
  listSkillsForExternalMcp,
  readSkillForExternalMcp,
  runBrowserExtTool,
  runCodingTool,
  runLocalBash,
  type CodingToolName,
  type Context,
  type ExternalMcpToolResult,
} from 'pi-bot/kernel';
import {
  EXTERNAL_MCP_TOOLS_PLUGIN_ID,
  EXTERNAL_MCP_TOOL_CATALOG,
  MAX_BASH_TIMEOUT_SEC,
} from '../shared/catalog.js';
import type { ExternalMcpToolCatalogItem } from '../shared/types.js';
import { guardBashCommand, resolveAndAuthorizePath } from './path-guard.js';
import type { ExternalMcpToolsStore } from './store.js';

const BROWSER_TOOL_NAMES = [
  'browser_snapshot',
  'browser_read',
  'browser_screenshot',
  'browser_navigate',
  'browser_act',
] as const;

const CODING_TOOL_NAMES = ['list_dir', 'read', 'grep', 'glob', 'write', 'edit'] as const;

const CATALOG_BY_NAME = new Map<string, ExternalMcpToolCatalogItem>(
  EXTERNAL_MCP_TOOL_CATALOG.map((item) => [item.name, item]),
);

const disabledResult = (name: string): ExternalMcpToolResult => ({
  text: `工具「${name}」当前未开放，请在「设置 → 外部 MCP 工具箱」启用总开关并勾选该工具。`,
  isError: true,
});

function buildBrowserScope(clientId: string): string {
  return `external-mcp:${clientId}`;
}

export function registerExternalMcpTools(ctx: Context, store: ExternalMcpToolsStore): Array<() => void> {
  const disposers: Array<() => void> = [];
  const codingDefs = getCodingToolDefinitions();
  const browserDefs = new Map(getBrowserExtToolDefinitions(BROWSER_TOOL_NAMES).map((d) => [d.name, d]));

  const register = (input: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    execute: Parameters<Context['externalMcp']['registerTool']>[0]['execute'];
  }) => {
    const meta = CATALOG_BY_NAME.get(input.name);
    if (!meta) return;
    disposers.push(
      ctx.externalMcp.registerTool({
        pluginId: EXTERNAL_MCP_TOOLS_PLUGIN_ID,
        name: input.name,
        description: input.description,
        inputSchema: input.inputSchema,
        risk: meta.risk,
        annotations: meta.annotations,
        isVisible: () => store.isToolEnabled(input.name),
        execute: async (args, callCtx) => {
          if (!store.isToolEnabled(input.name)) return disabledResult(input.name);
          return await input.execute(args, callCtx);
        },
      }),
    );
  };

  // 1. Coding tools (reusing built-in read/write/edit/list_dir/grep/glob directly)
  for (const name of CODING_TOOL_NAMES) {
    const def = codingDefs[name];
    const isWrite = name === 'write' || name === 'edit';
    const allowDefault = name === 'list_dir' || name === 'grep' || name === 'glob';
    register({
      name,
      description: `${def.description}\n\n（受「外部 MCP 工具箱」白名单目录约束；未配置目录或越界路径会被拒绝。）`,
      inputSchema: def.inputSchema,
      execute: async (args) => {
        const settings = store.getSettings();
        const auth = resolveAndAuthorizePath({
          rawPath: args.path,
          roots: settings.allowedRoots,
          requireWrite: isWrite,
          defaultToFirstRoot: allowDefault,
        });
        if (!auth.ok) return { text: auth.message, isError: true };
        return await runCodingTool({
          toolName: name as CodingToolName,
          cwd: auth.rootPath,
          args: { ...args, path: auth.relativePath },
        });
      },
    });
  }

  // 2. Local shell tool (reusing pi-durable createBashTool with no Bot secrets)
  register({
    name: 'bash',
    description: '在已配置的 rw 白名单目录内执行本机 Shell 命令（不注入 Bot secrets；硬拒绝字面引用凭据路径）。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 Shell 命令。' },
        cwd: { type: 'string', description: '可选工作目录（必须落在 rw 白名单目录内；缺省使用首个 rw 白名单目录）。' },
        timeout: { type: 'number', description: `超时时间（秒），上限 ${MAX_BASH_TIMEOUT_SEC}。` },
      },
      required: ['command'],
    },
    execute: async (args) => {
      const settings = store.getSettings();
      const command = typeof args.command === 'string' ? args.command : '';
      const guard = guardBashCommand({ command, cwd: args.cwd, roots: settings.allowedRoots });
      if (!guard.ok) return { text: guard.message, isError: true };
      const reqTimeout = typeof args.timeout === 'number' && Number.isFinite(args.timeout) ? args.timeout : undefined;
      const timeoutSec = Math.min(MAX_BASH_TIMEOUT_SEC, Math.max(1, reqTimeout ?? settings.bashTimeoutSec));
      return await runLocalBash({ cwd: guard.cwd, command, timeoutSec });
    },
  });

  // 3. Remote SSH tools (reusing remote-tools.ts)
  register({
    name: 'env_list',
    description: '列出 Pi-Bot 平台已配置的远程 SSH 服务器环境。',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ text: formatEnvListText() }),
  });

  register({
    name: 'remote_bash',
    description: '在指定的已配置远程 SSH 环境上执行 Shell 命令（复用 Pi-Bot 的 environmentsPool）。',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: '远程机器 ID（来自 env_list）。' },
        command: { type: 'string', description: '要在远程机器执行的 Shell 命令。' },
        timeout: { type: 'number', description: `超时秒数，上限 ${MAX_BASH_TIMEOUT_SEC}。` },
      },
      required: ['machine', 'command'],
    },
    execute: async (args, callCtx) => {
      const machine = typeof args.machine === 'string' ? args.machine.trim() : '';
      const command = typeof args.command === 'string' ? args.command : '';
      const settings = store.getSettings();
      const reqTimeout = typeof args.timeout === 'number' && Number.isFinite(args.timeout) ? args.timeout : undefined;
      const timeout = Math.min(MAX_BASH_TIMEOUT_SEC, Math.max(1, reqTimeout ?? settings.bashTimeoutSec));
      const res = await executeRemoteBash({
        services: ctx.pluginServices,
        conversationId: callCtx.sourceId,
        machine,
        command,
        timeout,
      });
      return { text: res.text, ...(res.isError ? { isError: true } : {}) };
    },
  });

  // 4. Browser extension tools (reusing exact schemas and runner from browser-ext.ts)
  for (const name of BROWSER_TOOL_NAMES) {
    const def = browserDefs.get(name);
    if (!def) continue;
    register({
      name,
      description: def.description,
      inputSchema: def.inputSchema,
      execute: async (args, callCtx) => {
        if (name === 'browser_navigate') {
          const url = typeof args.url === 'string' ? args.url.trim() : '';
          if (!/^https?:\/\//i.test(url)) {
            return { text: 'browser_navigate 只支持 http:// 或 https:// 地址。', isError: true };
          }
        }
        if (name === 'browser_act') {
          const steps = Array.isArray(args.steps) ? args.steps : [];
          if (steps.length === 0 || steps.length > 20) {
            return { text: 'browser_act 的 steps 需为 1–20 步。', isError: true };
          }
        }
        return await runBrowserExtTool({
          browserExt: ctx.browserExt,
          toolName: name,
          args,
          scope: buildBrowserScope(callCtx.clientId),
          botLabel: '外部接入',
        });
      },
    });
  }

  // 5. Skills, memory search, and platform MCP proxy
  register({
    name: 'skill_list',
    description: '列出 Pi-Bot 平台共享技能；传入 botId 时同时列出该 Bot 的私有技能。',
    inputSchema: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: '可选：目标 Bot ID，不传仅列出 shared/agents/builtin 技能。' },
      },
    },
    execute: async (args) => {
      const botId = typeof args.botId === 'string' && args.botId.trim() ? args.botId.trim() : undefined;
      if (botId && !ctx.store.getBot(botId)) {
        return { text: `没有 Bot「${botId}」，可先用 list_bots 查看。`, isError: true };
      }
      const skills = listSkillsForExternalMcp(botId);
      if (skills.length === 0) return { text: '（没有可用技能）' };
      return {
        text: skills.map((s) => `- \`${s.name}\`（${s.source}）：${s.description || '无描述'}`).join('\n'),
      };
    },
  });

  register({
    name: 'skill_read',
    description: '读取指定技能的 SKILL.md 正文（未传 botId 时仅限共享/用户级/内置技能）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '技能名称（来自 skill_list）。' },
        botId: { type: 'string', description: '可选：目标 Bot ID，读取该 Bot 私有技能时使用。' },
      },
      required: ['name'],
    },
    execute: async (args) => {
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      const botId = typeof args.botId === 'string' && args.botId.trim() ? args.botId.trim() : undefined;
      if (!name) return { text: 'name 必填', isError: true };
      if (botId && !ctx.store.getBot(botId)) {
        return { text: `没有 Bot「${botId}」，可先用 list_bots 查看。`, isError: true };
      }
      return readSkillForExternalMcp(name, botId);
    },
  });

  register({
    name: 'memory_search',
    description: '按 botId 检索指定 Bot 的记忆文件与历史对话索引（只读，不创建新对话）。',
    inputSchema: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: '目标 Bot ID（可用 list_bots 查看）。' },
        query: { type: 'string', description: '检索关键词。' },
        scope: {
          type: 'string',
          enum: ['all', 'memory', 'conversations'],
          description: '搜索范围，默认 all。',
        },
        limit: { type: 'number', description: '返回条数上限（1–30），默认 8。' },
      },
      required: ['botId', 'query'],
    },
    execute: async (args) => {
      const botId = typeof args.botId === 'string' ? args.botId.trim() : '';
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!botId || !query) return { text: 'botId 和 query 必填', isError: true };
      const bot = ctx.store.getBot(botId);
      if (!bot) return { text: `没有 Bot「${botId}」，可先用 list_bots 查看。`, isError: true };
      const scope =
        args.scope === 'memory' || args.scope === 'conversations' ? args.scope : 'all';
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;
      const text = await ctx.memory.service.searchMemory({
        bot,
        query,
        scope,
        limit,
        via: 'tool',
      });
      return { text };
    },
  });

  register({
    name: 'platform_mcp_list',
    description: '列出 Pi-Bot 平台已接入的其它外部/stdio MCP 服务及其工具列表。',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: '可选：按服务名筛选。' },
        query: { type: 'string', description: '可选：按工具名或描述子串筛选。' },
        includeSchema: { type: 'boolean', description: '是否附带参数 schema，默认 true。' },
      },
    },
    execute: async (args) => {
      return await listPlatformMcpTools({
        server: typeof args.server === 'string' ? args.server : undefined,
        query: typeof args.query === 'string' ? args.query : undefined,
        includeSchema: args.includeSchema !== false,
      });
    },
  });

  register({
    name: 'platform_mcp_call',
    description: '代理调用 Pi-Bot 平台已接入的其它外部/stdio MCP 工具。',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: '目标 MCP 服务名（来自 platform_mcp_list）。' },
        tool: { type: 'string', description: '目标工具名。' },
        arguments: { type: 'object', description: '传给目标工具的参数对象，默认 {}。' },
      },
      required: ['server', 'tool'],
    },
    execute: async (args) => {
      const server = typeof args.server === 'string' ? args.server : '';
      const tool = typeof args.tool === 'string' ? args.tool : '';
      const callArgs =
        args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {};
      return await callPlatformMcpTool({ server, tool, arguments: callArgs });
    },
  });

  return disposers;
}
