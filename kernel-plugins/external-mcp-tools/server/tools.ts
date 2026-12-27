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

function compactText(value: unknown, max = 140): string {
  const raw = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function safeAuditUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '(empty)';
  try {
    const parsed = new URL(trimmed);
    return compactText(`${parsed.origin}${parsed.pathname}`, 140);
  } catch {
    const schemeEnd = trimmed.indexOf(':');
    return schemeEnd > 0 ? `${compactText(trimmed.slice(0, schemeEnd), 24)}:(invalid)` : compactText(trimmed, 60);
  }
}

const disabledResult = (name: string): ExternalMcpToolResult => ({
  text: `工具「${name}」当前未开放，请在「设置 → 外部 MCP 工具」启用总开关并勾选该工具。`,
  isError: true,
  auditDecision: 'deny',
  auditDetail: 'reason=tool_disabled',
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
      description: `${def.description}\n\n（受「外部 MCP 工具」白名单目录约束；未配置目录或越界路径会被拒绝。）`,
      inputSchema: def.inputSchema,
      execute: async (args) => {
        const settings = store.getSettings();
        const auth = resolveAndAuthorizePath({
          rawPath: args.path,
          roots: settings.allowedRoots,
          requireWrite: isWrite,
          defaultToFirstRoot: allowDefault,
        });
        if (!auth.ok) {
          return {
            text: auth.message,
            isError: true,
            auditDecision: 'deny',
            auditDetail: `path=${compactText(args.path || '(empty)')} reason=path_guard`,
          };
        }
        // Always pass the canonical absolute path so pi-durable/normalizeArgPath cannot re-expand `~` or `@`.
        const res = await runCodingTool({
          toolName: name as CodingToolName,
          cwd: auth.rootPath,
          args: { ...args, path: auth.targetPath },
        });
        return {
          ...res,
          auditDecision: 'allow',
          auditDetail: `path=${auth.targetPath}`,
        };
      },
    });
  }

  // 2. Local shell tool (reusing pi-durable createBashTool with no Bot secrets)
  register({
    name: 'bash',
    description:
      '以当前系统用户身份执行本机 Shell 命令（rw 白名单仅决定起始工作目录 cwd，不限制命令访问范围；不注入 Bot secrets，仅对字面凭据路径做基础拦截；开启后直接执行、不经逐次审批）。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 Shell 命令。' },
        cwd: { type: 'string', description: '可选起始工作目录（必须落在 rw 白名单目录内；缺省使用首个 rw 白名单目录）。' },
        timeout: { type: 'number', description: `超时时间（秒），上限 ${MAX_BASH_TIMEOUT_SEC}。` },
      },
      required: ['command'],
    },
    execute: async (args) => {
      const settings = store.getSettings();
      const command = typeof args.command === 'string' ? args.command : '';
      const guard = guardBashCommand({ command, cwd: args.cwd, roots: settings.allowedRoots });
      if (!guard.ok) {
        return {
          text: guard.message,
          isError: true,
          auditDecision: 'deny',
          auditDetail: `cwd=${compactText(args.cwd || '(default)')} cmd=${compactText(command)} reason=bash_guard`,
        };
      }
      const reqTimeout = typeof args.timeout === 'number' && Number.isFinite(args.timeout) ? args.timeout : undefined;
      const timeoutSec = Math.min(MAX_BASH_TIMEOUT_SEC, Math.max(1, reqTimeout ?? settings.bashTimeoutSec));
      const res = await runLocalBash({ cwd: guard.cwd, command, timeoutSec });
      return {
        ...res,
        auditDecision: 'allow',
        auditDetail: `cwd=${guard.cwd} cmd=${compactText(command)}`,
      };
    },
  });

  // 3. Remote SSH tools (reusing remote-tools.ts)
  register({
    name: 'env_list',
    description: '列出 Pi-Bot 平台已配置的远程 SSH 服务器环境。',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({
      text: formatEnvListText(),
      auditDecision: 'allow',
      auditDetail: 'op=env_list',
    }),
  });

  register({
    name: 'remote_bash',
    description: '在指定的已配置远程 SSH 环境上执行 Shell 命令（复用 Pi-Bot 的 environmentsPool；开启后直接执行、不经逐次审批）。',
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
      return {
        text: res.text,
        ...(res.isError ? { isError: true } : {}),
        auditDecision: 'allow',
        auditDetail: `machine=${compactText(machine || '(empty)', 60)} cmd=${compactText(command)}`,
      };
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
            return {
              text: 'browser_navigate 只支持 http:// 或 https:// 地址。',
              isError: true,
              auditDecision: 'deny',
              auditDetail: `url=${safeAuditUrl(url)} reason=invalid_scheme`,
            };
          }
        }
        if (name === 'browser_act') {
          const steps = Array.isArray(args.steps) ? args.steps : [];
          if (steps.length === 0 || steps.length > 20) {
            return {
              text: 'browser_act 的 steps 需为 1–20 步。',
              isError: true,
              auditDecision: 'deny',
              auditDetail: 'reason=invalid_steps',
            };
          }
        }
        const res = await runBrowserExtTool({
          browserExt: ctx.browserExt,
          toolName: name,
          args,
          scope: buildBrowserScope(callCtx.clientId),
          botLabel: '外部接入',
        });
        const auditDetail =
          name === 'browser_navigate'
            ? `url=${safeAuditUrl(String(args.url ?? ''))}`
            : name === 'browser_act'
              ? `steps=${Array.isArray(args.steps) ? args.steps.length : 0}`
              : `tab=${typeof args.tabId === 'number' ? args.tabId : 'active'}`;
        return { ...res, auditDecision: 'allow', auditDetail };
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
        return {
          text: `没有 Bot「${botId}」，可先用 list_bots 查看。`,
          isError: true,
          auditDecision: 'deny',
          auditDetail: `botId=${compactText(botId, 64)} reason=unknown_bot`,
        };
      }
      const skills = listSkillsForExternalMcp(botId);
      const auditDetail = `botId=${botId ?? 'shared'}`;
      if (skills.length === 0) return { text: '（没有可用技能）', auditDecision: 'allow', auditDetail };
      return {
        text: skills.map((s) => `- \`${s.name}\`（${s.source}）：${s.description || '无描述'}`).join('\n'),
        auditDecision: 'allow',
        auditDetail,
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
      if (!name) {
        return {
          text: 'name 必填',
          isError: true,
          auditDecision: 'deny',
          auditDetail: `skill=(empty) botId=${botId ?? 'shared'}`,
        };
      }
      if (botId && !ctx.store.getBot(botId)) {
        return {
          text: `没有 Bot「${botId}」，可先用 list_bots 查看。`,
          isError: true,
          auditDecision: 'deny',
          auditDetail: `skill=${compactText(name, 64)} botId=${compactText(botId, 64)}`,
        };
      }
      const res = readSkillForExternalMcp(name, botId);
      return {
        ...res,
        auditDecision: 'allow',
        auditDetail: `skill=${compactText(name, 64)} botId=${botId ?? 'shared'}`,
      };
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
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          default: 8,
          description:
            '每类来源（记忆文件、历史会话）各自返回的条数上限（整数 1–30），默认 8；scope="all" 时最多返回 2×limit 条。',
        },
      },
      required: ['botId', 'query'],
    },
    execute: async (args) => {
      const botId = typeof args.botId === 'string' ? args.botId.trim() : '';
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!botId || !query) {
        return {
          text: 'botId 和 query 必填',
          isError: true,
          auditDecision: 'deny',
          auditDetail: `botId=${compactText(botId || '(empty)', 64)} reason=invalid_args`,
        };
      }
      const bot = ctx.store.getBot(botId);
      if (!bot) {
        return {
          text: `没有 Bot「${botId}」，可先用 list_bots 查看。`,
          isError: true,
          auditDecision: 'deny',
          auditDetail: `botId=${compactText(botId, 64)} reason=invalid_args`,
        };
      }
      const scope =
        args.scope === 'memory' || args.scope === 'conversations' ? args.scope : 'all';
      let limit: number | undefined;
      if (args.limit !== undefined) {
        if (
          typeof args.limit !== 'number' ||
          !Number.isInteger(args.limit) ||
          args.limit < 1 ||
          args.limit > 30
        ) {
          return {
            text: 'limit 必须是 1–30 之间的整数。',
            isError: true,
            auditDecision: 'deny',
            auditDetail: `botId=${bot.id} scope=${scope} reason=invalid_args`,
          };
        }
        limit = args.limit;
      }
      const text = await ctx.memory.service.searchMemory({
        bot,
        query,
        scope,
        limit,
        via: 'tool',
      });
      // Never record query text in audit (D46).
      return {
        text,
        auditDecision: 'allow',
        auditDetail: `botId=${bot.id} scope=${scope}`,
      };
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
      const res = await listPlatformMcpTools({
        server: typeof args.server === 'string' ? args.server : undefined,
        query: typeof args.query === 'string' ? args.query : undefined,
        includeSchema: args.includeSchema !== false,
      });
      return {
        ...res,
        auditDecision: 'allow',
        auditDetail: `server=${compactText(args.server || 'all', 64)}`,
      };
    },
  });

  register({
    name: 'platform_mcp_call',
    description: '代理调用 Pi-Bot 平台已接入的其它外部/stdio MCP 工具（开启后直接执行、不经逐次审批）。',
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
      const res = await callPlatformMcpTool({ server, tool, arguments: callArgs });
      // Never record tool arguments in audit.
      return {
        ...res,
        auditDecision: 'allow',
        auditDetail: `server=${compactText(server || '(empty)', 64)} tool=${compactText(tool || '(empty)', 80)}`,
      };
    },
  });

  return disposers;
}
