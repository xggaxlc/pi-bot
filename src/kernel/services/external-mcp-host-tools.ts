import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolExecutionResult } from '@earendil-works/pi-durable';
import { createBashTool } from '@earendil-works/pi-durable/tools';
import { toLlmContent } from '@earendil-works/pi-mcp';
import { McpOAuthAuthorizationRequiredError } from '@earendil-works/pi-mcp/oauth';
import {
  OAUTH_REQUIRED_MESSAGE,
  formatMcpErrorMessage,
  loadMcpConfig,
  sanitizeMcpToolName,
} from '../../domain/mcp-config.js';
import {
  expandToolPath,
  isPathInside,
  realpathIfExists,
  resolveCanonicalPath,
  resolveCanonicalPathChecked,
  resolveCanonicalToolPath,
  samePath,
  type CanonicalPathCheck,
} from '../../domain/path-normalize.js';
import { scanShellPathCandidates } from '../../domain/shell-secrets-scan.js';
import {
  agentsSkillsDir,
  builtinSkillsDir,
  discoverSkills,
  readSkill as readSkillFromList,
  skillFileListing,
  skillRootPaths,
  type Skill,
} from '../../domain/skills.js';
import { PATHS } from '../../config.js';
import { createBrowserExtPlugin } from '../../plugins/browser-ext.js';
import { codingTools } from '../../plugins/coding.js';
import { executeRemoteBash, formatEnvListText } from '../../plugins/remote-tools.js';
import { isProtectedSecretsTarget } from '../../runtime/approval-helpers.js';
import type { BrowserExtRelay } from '../../runtime/browser-ext-relay.js';
import { defaultLocalEnv } from '../../runtime/conversation-env.js';
import { globalMcpManager, mcpTools } from '../../runtime/mcp-manager/service.js';
import type { PluginServices } from '../../runtime/services.js';
import { wrapLlmBlocks } from '../../security/external-content.js';
import type {
  ExternalMcpContentBlock,
  ExternalMcpToolDefinition,
  ExternalMcpToolResult,
} from './external-mcp-registry.js';

export {
  expandToolPath,
  isPathInside,
  isProtectedSecretsTarget,
  realpathIfExists,
  resolveCanonicalPath,
  resolveCanonicalPathChecked,
  resolveCanonicalToolPath,
  samePath,
  scanShellPathCandidates,
  executeRemoteBash,
  formatEnvListText,
  type CanonicalPathCheck,
};

const MAX_BASH_OUTPUT_BYTES = 20 * 1024;
const MAX_BASH_TIMEOUT_SEC = 120;
const MAX_PLATFORM_MCP_LISTED_TOOLS = 40;
const MAX_PLATFORM_MCP_SCHEMA_CHARS = 2400;

export type CodingToolName = 'read' | 'write' | 'edit' | 'list_dir' | 'grep' | 'glob';

/**
 * Strongly-typed bundle of host-side tool runners and path-guard helpers exposed
 * to cordis plugins declaring `inject: ['externalMcp']` via `ctx.externalMcp.hostTools`.
 */
export interface KernelExternalMcpHostTools {
  readonly callPlatformMcpTool: typeof callPlatformMcpTool;
  readonly executeRemoteBash: typeof executeRemoteBash;
  readonly expandToolPath: typeof expandToolPath;
  readonly formatEnvListText: typeof formatEnvListText;
  readonly getBrowserExtToolDefinitions: typeof getBrowserExtToolDefinitions;
  readonly getCodingToolDefinitions: typeof getCodingToolDefinitions;
  readonly isPathInside: typeof isPathInside;
  readonly isProtectedSecretsTarget: typeof isProtectedSecretsTarget;
  readonly listPlatformMcpTools: typeof listPlatformMcpTools;
  readonly listSkillsForExternalMcp: typeof listSkillsForExternalMcp;
  readonly readSkillForExternalMcp: typeof readSkillForExternalMcp;
  readonly realpathIfExists: typeof realpathIfExists;
  readonly resolveCanonicalPath: typeof resolveCanonicalPath;
  readonly resolveCanonicalPathChecked: typeof resolveCanonicalPathChecked;
  readonly resolveCanonicalToolPath: typeof resolveCanonicalToolPath;
  readonly runBrowserExtTool: typeof runBrowserExtTool;
  readonly runCodingTool: typeof runCodingTool;
  readonly runLocalBash: typeof runLocalBash;
  readonly samePath: typeof samePath;
  readonly scanShellPathCandidates: typeof scanShellPathCandidates;
}

const CODING_TOOL_MAP = {
  read: codingTools.readTool,
  write: codingTools.writeTool,
  edit: codingTools.editTool,
  list_dir: codingTools.listDir,
  grep: codingTools.grepTool,
  glob: codingTools.globTool,
} as const;

function toExternalMcpResult(raw: ToolExecutionResult): ExternalMcpToolResult {
  const blocks: ExternalMcpContentBlock[] = [];
  if (Array.isArray(raw.output)) {
    for (const part of raw.output) {
      if (part.type === 'text' && typeof part.text === 'string') {
        blocks.push({ type: 'text', text: part.text });
      } else if (part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string') {
        blocks.push({ type: 'image', data: part.data, mimeType: part.mimeType });
      }
    }
  }
  const diagLines: string[] = [];
  if (Array.isArray(raw.diagnostics)) {
    for (const diag of raw.diagnostics) {
      if (diag && typeof diag.message === 'string' && diag.message.trim()) {
        diagLines.push(diag.message.trim());
      }
    }
  }
  if (diagLines.length > 0) {
    const joined = diagLines.join('\n');
    const last = blocks.at(-1);
    if (last && last.type === 'text') {
      blocks[blocks.length - 1] = { type: 'text', text: last.text ? `${last.text}\n\n${joined}` : joined };
    } else {
      blocks.push({ type: 'text', text: joined });
    }
  }
  if (blocks.length === 0) {
    const text = typeof raw.structuredOutput === 'string' ? raw.structuredOutput : '';
    blocks.push({ type: 'text', text });
  }
  return {
    content: blocks,
    ...(raw.isError ? { isError: true } : {}),
  };
}

/** Reuse exact descriptions and schemas from the built-in coding tools. */
export function getCodingToolDefinitions(): Record<CodingToolName, ExternalMcpToolDefinition> {
  const out = {} as Record<CodingToolName, ExternalMcpToolDefinition>;
  for (const [name, tool] of Object.entries(CODING_TOOL_MAP) as Array<[CodingToolName, (typeof CODING_TOOL_MAP)[CodingToolName]]>) {
    out[name] = {
      name,
      description: tool.description.trim(),
      inputSchema: tool.parameters as unknown as Record<string, unknown>,
    };
  }
  return out;
}

/** Execute one built-in coding tool against a local `NodeExecutionEnv` rooted at `cwd`. */
export async function runCodingTool(input: {
  toolName: CodingToolName;
  cwd: string;
  args: Record<string, unknown>;
}): Promise<ExternalMcpToolResult> {
  const tool = CODING_TOOL_MAP[input.toolName];
  const env = defaultLocalEnv(input.cwd);
  const api = {
    env,
    agent: async () => ({ model: undefined }),
    models: undefined,
    output: () => {},
    retainedOutput: () => ({ text: '', truncated: false }),
    diagnostic: () => {},
  };
  try {
    const raw = await tool.execute(input.args as never, api as never, BACKGROUND_CONTEXT as never);
    return toExternalMcpResult(raw as ToolExecutionResult);
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
}

/** Execute a local shell command using pi-durable's `createBashTool()` with NO Bot secrets injected. */
export async function runLocalBash(input: {
  cwd: string;
  command: string;
  timeoutSec?: number;
}): Promise<ExternalMcpToolResult> {
  const timeout = Math.min(
    MAX_BASH_TIMEOUT_SEC,
    Math.max(1, Math.floor(Number.isFinite(input.timeoutSec) ? input.timeoutSec! : 30)),
  );
  const env = defaultLocalEnv(input.cwd);
  let captured = '';
  let truncated = false;
  const diagnostics: Array<{ severity: string; code?: string; message: string }> = [];
  const api = {
    env,
    outputWindow: undefined,
    output: (chunk: string | Uint8Array) => {
      const piece = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (Buffer.byteLength(captured, 'utf8') >= MAX_BASH_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const next = captured + piece;
      const bytes = Buffer.byteLength(next, 'utf8');
      if (bytes <= MAX_BASH_OUTPUT_BYTES) {
        captured = next;
      } else {
        truncated = true;
        const buf = Buffer.from(next, 'utf8').subarray(0, MAX_BASH_OUTPUT_BYTES);
        const sliced = buf.toString('utf8');
        captured = sliced.endsWith('\uFFFD') ? sliced.slice(0, -1) : sliced;
      }
    },
    retainedOutput: () => ({ text: captured, truncated }),
    diagnostic: (diag: { severity: string; code?: string; message: string }) => {
      if (diag?.code === 'full_output') return;
      diagnostics.push(diag);
    },
  };

  const base = createBashTool({
    prepare: (execution) => {
      const cleanedEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && k !== 'PI_BOT_PASSWORD') cleanedEnv[k] = v;
      }
      execution.env = cleanedEnv;
      execution.inheritEnv = false;
      execution.cwd = input.cwd;
    },
  });

  try {
    const raw = await base.execute({ command: input.command, timeout }, api as never, BACKGROUND_CONTEXT as never);
    const structured = (raw as { structuredOutput?: { output?: string; truncated?: boolean; exitCode?: number } })
      .structuredOutput;
    const textBody = structured?.output ?? captured;
    const lines: string[] = [];
    if (textBody) lines.push(textBody);
    if (structured?.truncated || truncated) {
      lines.push(`[输出已截断，最多保留 ${MAX_BASH_OUTPUT_BYTES / 1024}KB]`);
    }
    for (const d of [...diagnostics, ...((raw as ToolExecutionResult).diagnostics ?? [])]) {
      if (d?.code === 'full_output') continue;
      if (d?.message) lines.push(d.message);
    }
    return {
      text: lines.join('\n') || '(no output)',
      ...((raw as ToolExecutionResult).isError ? { isError: true } : {}),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const parts = [captured.trim(), msg].filter(Boolean);
    return { text: parts.join('\n\n'), isError: true };
  }
}

/** Reuse exact tool descriptions and JSON schemas from `createBrowserExtPlugin`. */
export function getBrowserExtToolDefinitions(names: readonly string[]): ExternalMcpToolDefinition[] {
  const wanted = new Set(names);
  const plugin = createBrowserExtPlugin({} as PluginServices, { includeEval: false });
  return (plugin.tools ?? [])
    .filter((tool) => wanted.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description.trim(),
      inputSchema: tool.parameters as unknown as Record<string, unknown>,
    }));
}

/** Execute a browser extension tool through the host `BrowserExtRelay` without a Bot conversation. */
export async function runBrowserExtTool(input: {
  browserExt: BrowserExtRelay;
  toolName: string;
  args: Record<string, unknown>;
  scope: string;
  botLabel?: string;
}): Promise<ExternalMcpToolResult> {
  const shimServices = {
    browserExtCall: async (req: { tool: string; params?: Record<string, unknown>; timeoutMs?: number }) => {
      const params = req.params ?? {};
      const assetId = typeof params.assetId === 'string' ? params.assetId : undefined;
      return await input.browserExt.call(req.tool, params, {
        assetId,
        scope: input.scope,
        botLabel: input.botLabel ?? '外部接入',
        ...(typeof req.timeoutMs === 'number' ? { timeoutMs: req.timeoutMs } : {}),
      });
    },
    browserExtAssetVersion: (assetId: string) => input.browserExt.assetVersion(assetId),
  } as unknown as PluginServices;

  const plugin = createBrowserExtPlugin(shimServices, { includeEval: false });
  const tool = (plugin.tools ?? []).find((entry) => entry.name === input.toolName);
  if (!tool) {
    return { text: `未知浏览器工具：${input.toolName}`, isError: true };
  }
  const api = { conversationId: input.scope };
  try {
    const raw = await tool.execute(input.args as never, api as never, BACKGROUND_CONTEXT as never);
    return toExternalMcpResult(raw as ToolExecutionResult);
  } catch (error) {
    return { text: error instanceof Error ? error.message : String(error), isError: true };
  }
}

/** List skills visible to external MCP: shared/agents/builtin when `botId` omitted; includes bot-private when provided. */
export function listSkillsForExternalMcp(botId?: string): Skill[] {
  if (botId) {
    const dirs = skillRootPaths(botId);
    return discoverSkills([
      { source: 'bot', dir: dirs.private },
      { source: 'shared', dir: dirs.shared },
      { source: 'agents', dir: dirs.agents },
      { source: 'builtin', dir: dirs.builtin },
    ]);
  }
  return discoverSkills([
    { source: 'shared', dir: PATHS.skills },
    { source: 'agents', dir: agentsSkillsDir() },
    { source: 'builtin', dir: builtinSkillsDir() },
  ]);
}

/** Read a single skill visible to external MCP (no bot-private leakage when `botId` is omitted). */
export function readSkillForExternalMcp(name: string, botId?: string): ExternalMcpToolResult {
  const skills = listSkillsForExternalMcp(botId);
  const result = readSkillFromList(skills, name);
  if (result.ok === false) {
    const text =
      result.reason === 'invalid'
        ? `非法技能名「${result.name}」：只接受单个技能目录名，不能包含 / \\ .. 或绝对路径。`
        : `没有找到技能 ${result.name}`;
    return { text, isError: true };
  }
  const listing = skillFileListing(result.skill);
  const filesBlock =
    listing.total === 0
      ? ''
      : `\n\n## 同目录文件\n${listing.files.map((f) => `- ${f.path} (${f.bytes} 字节)`).join('\n')}`;
  return {
    text: `# ${result.skill.name}（${result.skill.source}）\n\n${result.text}${filesBlock}`,
  };
}

/** List tools from platform-configured external MCP servers via `globalMcpManager`. */
export async function listPlatformMcpTools(args: {
  server?: string;
  query?: string;
  includeSchema?: boolean;
}): Promise<ExternalMcpToolResult> {
  const config = loadMcpConfig();
  const serverFilter = typeof args.server === 'string' ? args.server.trim() : '';
  const queryFilter = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const includeSchema = args.includeSchema !== false;

  const names = new Set<string>();
  for (const [name, cfg] of Object.entries(config.mcpServers ?? {})) {
    if (cfg && typeof cfg === 'object' && cfg.enabled !== false) names.add(name);
  }
  for (const { name } of globalMcpManager.listClients()) names.add(name);

  const selected = [...names].sort((a, b) => a.localeCompare(b)).filter((n) => !serverFilter || n === serverFilter);
  if (selected.length === 0) {
    return {
      text: serverFilter
        ? `未找到已启用或已连接的外部 MCP 服务「${serverFilter}」。`
        : '（平台当前未配置任何已启用的外部 MCP 服务）',
    };
  }

  const sections: string[] = [];
  let listedCount = 0;
  let truncated = false;
  for (const serverName of selected) {
    const client = globalMcpManager.getClient(serverName);
    if (!client) {
      const err = globalMcpManager.getServerError(serverName);
      const state = globalMcpManager.needsSignIn(serverName) ? OAUTH_REQUIRED_MESSAGE : err ? `未连接（${err}）` : '未连接';
      sections.push(`## ${serverName} [${state}]`);
      continue;
    }
    const baseTools = globalMcpManager.getServerTools(serverName) as Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
    }>;
    const matched = queryFilter
      ? baseTools.filter(
          (t) =>
            t.name.toLowerCase().includes(queryFilter) ||
            (t.description ?? '').toLowerCase().includes(queryFilter),
        )
      : baseTools;
    if (queryFilter && matched.length === 0) continue;

    const lines: string[] = [`## ${serverName} [已连接，${matched.length} 个工具]`];
    for (const tool of matched) {
      if (listedCount >= MAX_PLATFORM_MCP_LISTED_TOOLS) {
        truncated = true;
        break;
      }
      listedCount += 1;
      const desc = tool.description?.trim().replace(/\s+/g, ' ');
      lines.push(`- \`${tool.name}\`${desc ? `：${desc.slice(0, 200)}` : ''}`);
      if (includeSchema) {
        const schema =
          tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
            ? (tool.inputSchema as Record<string, unknown>)
            : (mcpTools.find((entry) => entry.name === sanitizeMcpToolName(serverName, tool.name))?.parameters as
                | Record<string, unknown>
                | undefined);
        if (schema) {
          const raw = JSON.stringify(schema);
          lines.push(`  schema: ${raw.length > MAX_PLATFORM_MCP_SCHEMA_CHARS ? `${raw.slice(0, MAX_PLATFORM_MCP_SCHEMA_CHARS)}…` : raw}`);
        }
      }
    }
    sections.push(lines.join('\n'));
    if (truncated) break;
  }
  if (sections.length === 0) return { text: `（未找到匹配「${queryFilter}」的外部 MCP 工具）` };
  if (truncated) sections.push(`提示：已达单次列出上限 ${MAX_PLATFORM_MCP_LISTED_TOOLS} 个工具，请传 server 或 query 筛选。`);
  return { text: sections.join('\n\n') };
}

/** Call a tool on a platform-configured external MCP server via `globalMcpManager`. */
export async function callPlatformMcpTool(input: {
  server: string;
  tool: string;
  arguments?: Record<string, unknown>;
}): Promise<ExternalMcpToolResult> {
  const serverName = input.server.trim();
  const toolName = input.tool.trim();
  if (!serverName || !toolName) {
    return { text: 'Error: server 和 tool 必填', isError: true };
  }
  if (globalMcpManager.needsSignIn(serverName)) {
    return { text: OAUTH_REQUIRED_MESSAGE, isError: true };
  }
  const client = globalMcpManager.getClient(serverName);
  if (!client) {
    const err = globalMcpManager.getServerError(serverName);
    return {
      text: err
        ? `外部 MCP 服务「${serverName}」当前未连接：${err}`
        : `外部 MCP 服务「${serverName}」未连接或未启用`,
      isError: true,
    };
  }
  try {
    const timeoutMs = globalMcpManager.getCallTimeoutMs(serverName);
    const result = await client.callTool(toolName, input.arguments ?? {}, timeoutMs !== undefined ? { timeoutMs } : undefined);
    const wrapped = wrapLlmBlocks(toLlmContent(result), { source: 'mcp', attrs: { server: serverName, tool: toolName } });
    const content: ExternalMcpContentBlock[] = [];
    for (const block of wrapped) {
      if (block.type === 'text' && typeof block.text === 'string') {
        content.push({ type: 'text', text: block.text });
      } else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
        content.push({ type: 'image', data: block.data, mimeType: block.mimeType });
      }
    }
    return {
      content: content.length > 0 ? content : [{ type: 'text', text: '(empty result)' }],
      ...(result.isError ? { isError: true } : {}),
    };
  } catch (error) {
    if (error instanceof McpOAuthAuthorizationRequiredError) {
      globalMcpManager.markNeedsSignIn(serverName, true);
    }
    const message = formatMcpErrorMessage(error, globalMcpManager.getServerResolvedSecrets(serverName));
    return { text: `MCP tool error: ${message}`, isError: true };
  }
}

export const externalMcpHostTools: Readonly<KernelExternalMcpHostTools> = Object.freeze({
  callPlatformMcpTool,
  executeRemoteBash,
  expandToolPath,
  formatEnvListText,
  getBrowserExtToolDefinitions,
  getCodingToolDefinitions,
  isPathInside,
  isProtectedSecretsTarget,
  listPlatformMcpTools,
  listSkillsForExternalMcp,
  readSkillForExternalMcp,
  realpathIfExists,
  resolveCanonicalPath,
  resolveCanonicalPathChecked,
  resolveCanonicalToolPath,
  runBrowserExtTool,
  runCodingTool,
  runLocalBash,
  samePath,
  scanShellPathCandidates,
});
